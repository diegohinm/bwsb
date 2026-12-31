import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";

import { tickersRouter } from "../tickers.routes.js";
import { tickersRepository } from "../../repositories/tickers.repository.js";
import { marketRepository } from "../../repositories/market.repository.js";
import { metricsRepository } from "../../repositories/metrics.repository.js";
import { mentionsRepository } from "../../repositories/mentions.repository.js";
import { alertsRepository } from "../../repositories/alerts.repository.js";
import { useTestRedditPolicy } from "../../services/social/__tests__/redditPolicyFixture.js";

/**
 * Regression (audit 2026-12-21, QA-004): `GET /api/tickers/:t/overview?timeframe=24h`
 * returned `mentions_over_time` for the previous 14 days — the route computed
 * the social window and then called `dailyMetrics(symbol, 14)` without it.
 * Every windowed social field must be bounded by the requested timeframe.
 *
 * No database: every repository the route reads is stubbed. Runs under a test
 * policy that permits Reddit analytics; the last case runs without it.
 */

type Stubbed = Record<string, unknown>;
const originals: Array<[Stubbed, string, unknown]> = [];
function stub(target: object, key: string, fn: unknown) {
  const t = target as Stubbed;
  originals.push([t, key, t[key]]);
  t[key] = fn;
}

let dailyCalls: Array<unknown> = [];
let stanceSince: string[] = [];
let restorePolicy: () => void = () => {};
let excludedStub = { items: 0, provenances: [] as string[] };

describe("GET /tickers/:ticker/overview — social window", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    restorePolicy = useTestRedditPolicy();
    stub(tickersRepository, "findByTicker", async (symbol: string) => ({ ticker: symbol, company_name: "Test" }));
    stub(tickersRepository, "narratives", async () => []);
    stub(tickersRepository, "ddQuality", async () => []);
    stub(tickersRepository, "dailyMetrics", async (_symbol: string, window: unknown) => {
      dailyCalls.push(window);
      return [];
    });
    stub(tickersRepository, "excludedMentions", async () => excludedStub);
    stub(marketRepository, "latestSnapshot", async () => null);
    stub(marketRepository, "shortInterest", async () => null);
    stub(marketRepository, "catalystsForTicker", async () => []);
    stub(metricsRepository, "latest5mForTicker", async () => null);
    stub(metricsRepository, "positioningForTicker", async () => null);
    stub(metricsRepository, "pumpForTicker", async () => null);
    stub(mentionsRepository, "stanceSplit", async (_symbol: string, since: string) => {
      stanceSince.push(since);
      return [];
    });
    stub(alertsRepository, "forTicker", async () => []);

    const app = express();
    app.use(tickersRouter);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    for (const [target, key, value] of originals.reverse()) target[key] = value;
    restorePolicy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  for (const [timeframe, hours] of [["24h", 24], ["1h", 1], ["7d", 168], ["bogus", 24]] as const) {
    it(`bounds mentions_over_time to the ${timeframe} window`, async () => {
      dailyCalls = [];
      stanceSince = [];
      const before = Date.now();
      const res = await fetch(`${baseUrl}/tickers/RDDT/overview?timeframe=${timeframe}`);
      const after = Date.now();
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: { social_window: Record<string, string> } };

      assert.equal(dailyCalls.length, 1);
      const window = dailyCalls[0] as { since: Date; until: Date };
      assert.ok(window && typeof window === "object", "a {since, until} window, not a day count");
      const span = window.until.getTime() - window.since.getTime();
      assert.equal(span, hours * 3_600_000);
      assert.ok(window.until.getTime() >= before && window.until.getTime() <= after);

      // The same window is used for the stance split and stated in the contract.
      assert.equal(stanceSince[0], window.since.toISOString());
      const declared = body.data.social_window;
      assert.equal(declared.timeframe, timeframe === "bogus" ? "24h" : timeframe);
      assert.equal(declared.since, window.since.toISOString());
      assert.equal(declared.until, window.until.toISOString());
      assert.equal(declared.bucket, "utc_day");
    });
  }

  it("with an unpermitted provenance stored: counts per record, names the exclusion, withholds the legacy sections as partial", async () => {
    restorePolicy();
    restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"], corpus: ["arctic_shift", "mindcase"] });
    excludedStub = { items: 46, provenances: ["mindcase"] };
    dailyCalls = [];
    stanceSince = [];
    try {
      const res = await fetch(`${baseUrl}/tickers/RDDT/overview?timeframe=24h`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        data: {
          withheld_sections: { reason: string; sections: string[] } | null;
          unavailable_sections: string[];
          social_window: { excluded: { items: number; provenances: string[] } | null };
        };
      };
      assert.equal(dailyCalls.length, 1, "mentions_over_time is computed from the permitted records");
      assert.deepEqual(body.data.social_window.excluded, { items: 46, provenances: ["mindcase"] });
      assert.equal(stanceSince.length, 0, "a legacy table with no provenance is not queried");
      assert.equal(body.data.withheld_sections?.reason, "reddit_analytics_partial");
      assert.ok(body.data.withheld_sections?.sections.includes("stance_split"));
      assert.ok(!body.data.withheld_sections?.sections.includes("mentions_over_time"));
      assert.ok(!body.data.unavailable_sections.includes("mentions_over_time"));
    } finally {
      excludedStub = { items: 0, provenances: [] };
    }
  });

  it("withholds every Reddit-derived section, without querying it, when analytics are not permitted", async () => {
    restorePolicy();
    restorePolicy = useTestRedditPolicy({ analytics: false });
    dailyCalls = [];
    stanceSince = [];
    const res = await fetch(`${baseUrl}/tickers/RDDT/overview?timeframe=24h`);
    assert.equal(res.status, 200, "market sections are still served");
    const body = (await res.json()) as {
      data: { withheld_sections: { reason: string; sections: string[] } | null; unavailable_sections: string[]; mentions_over_time: unknown[] };
    };
    assert.equal(dailyCalls.length, 0, "the social aggregate is not even queried");
    assert.equal(stanceSince.length, 0);
    assert.equal(body.data.withheld_sections?.reason, "reddit_analytics_disabled");
    for (const section of ["metrics", "stance_split", "mentions_over_time", "narratives", "alerts"]) {
      assert.ok(body.data.withheld_sections?.sections.includes(section), section);
      assert.ok(body.data.unavailable_sections.includes(section), section);
    }
    assert.deepEqual(body.data.mentions_over_time, []);
  });
});
