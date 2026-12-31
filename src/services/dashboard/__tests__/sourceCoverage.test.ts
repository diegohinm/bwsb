import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { StoredMarketPulse } from "../../../repositories/marketPulse.repository.js";
import type { StoredTrendingTicker } from "../../../repositories/socialSnapshots.repository.js";
import {
  classifyRedditCoverage,
  partialCoverageWarning,
  withExclusions,
  type RedditCoverage,
} from "../redditCoverage.js";
import { assembleMarketPulse, FORMULA_VERSION, MIN_CLASSIFIED_MENTIONS } from "../marketPulse.service.js";
import { assembleTickerStrip, currentRanking, type AssembleInput } from "../tickerStrip.service.js";
import { assembleTrendingTickers } from "../trendingTickers.service.js";
import { useTestRedditPolicy } from "../../social/__tests__/redditPolicyFixture.js";
// These surfaces count only records whose provider is permitted analytics, and
// the production default permits none: the file runs under an explicit policy
// that permits the providers its fixtures use. (Mock exclusion is the code's
// own rule, independent of the policy.)
let restoreRedditPolicy: () => void = () => {};
before(() => {
  restoreRedditPolicy = useTestRedditPolicy({ providers: ["arctic_shift", "mindcase", "mock"] });
});
after(() => restoreRedditPolicy());

/**
 * Regressions for the 2026-12-20 dashboard audit: Reddit ingestion had stored
 * nothing since 2026-12-17T18:06Z while every worker job reported success.
 *
 *   - Market Pulse said "No classified ticker mentions on Reddit in the last
 *     24h" under LIVE — a zero computed over a window holding no ingested
 *     content, presented as a measurement of Reddit.
 *   - The newest ticker ranking was EMPTY (the run wrote no rows), so the API
 *     fell back to the last non-empty batch, ~52 h old, and Trending Tickers
 *     served it as the "last 24h" Top 5 while the tape said "Ranking
 *     unavailable" for the same data.
 */

const NOW = new Date("2026-12-20T22:47:44.000Z");
const NEWEST_ITEM = "2026-12-17T18:06:45.000Z";
const OLD_BATCH = "2026-12-18T18:03:45.821Z";
const LATEST_RUN = "2026-12-20T22:47:44.246Z";

function day(endIso: string) {
  return { windowStart: new Date(Date.parse(endIso) - 86_400_000).toISOString(), windowEnd: endIso };
}

describe("classifyRedditCoverage", () => {
  it("is none when the newest stored item predates the window", () => {
    const c = classifyRedditCoverage({ newestItemAt: NEWEST_ITEM, ...day(NOW.toISOString()), toleranceSeconds: 900 });
    assert.equal(c.status, "none");
    assert.equal(c.newestItemAt, NEWEST_ITEM);
  });

  it("is none when nothing was ever stored", () => {
    assert.equal(
      classifyRedditCoverage({ newestItemAt: null, ...day(NOW.toISOString()), toleranceSeconds: 900 }).status,
      "none",
    );
  });

  it("is partial when content stops inside the window, beyond the tolerance", () => {
    const newest = new Date(NOW.getTime() - 3 * 3_600_000).toISOString();
    assert.equal(
      classifyRedditCoverage({ newestItemAt: newest, ...day(NOW.toISOString()), toleranceSeconds: 900 }).status,
      "partial",
    );
  });

  it("is complete when content reaches the window's end within the tolerance", () => {
    const newest = new Date(NOW.getTime() - 5 * 60_000).toISOString();
    assert.equal(
      classifyRedditCoverage({ newestItemAt: newest, ...day(NOW.toISOString()), toleranceSeconds: 900 }).status,
      "complete",
    );
  });
});

const NONE: RedditCoverage = classifyRedditCoverage({
  newestItemAt: NEWEST_ITEM, ...day(NOW.toISOString()), toleranceSeconds: 900,
});

function pulseRow(overrides: Partial<StoredMarketPulse> = {}): StoredMarketPulse {
  return {
    timeframe: "24h",
    ...day(NOW.toISOString()),
    score: null,
    bullishCount: 0,
    neutralCount: 0,
    bearishCount: 0,
    unclassifiedCount: 0,
    mentionCount: 0,
    itemCount: 0,
    postCount: 0,
    commentCount: 0,
    tickerCount: 0,
    subreddits: [],
    provider: null,
    excludedItemCount: 0,
    minClassifiedMentions: MIN_CLASSIFIED_MENTIONS,
    formulaVersion: FORMULA_VERSION,
    latestMentionAt: null,
    snapshotAt: NOW.toISOString(),
    ...overrides,
  };
}

describe("records excluded from the statistics", () => {
  const complete = classifyRedditCoverage({
    newestItemAt: "2026-11-10T15:59:00.000Z",
    windowStart: "2026-11-09T16:00:00.000Z",
    windowEnd: "2026-11-10T16:00:00.000Z",
    toleranceSeconds: 900,
  });

  it("make an otherwise complete window partial, and the warning says what was not counted", () => {
    assert.equal(complete.status, "complete");
    const partial = withExclusions(complete, { items: 46, provenances: ["mindcase"] });
    assert.equal(partial.status, "partial", "partial data is never described as complete");
    assert.deepEqual(partial.excluded, { items: 46, provenances: ["mindcase"] });
    assert.match(partialCoverageWarning(partial) ?? "", /46 stored item\(s\) from sources not permitted for statistics \(mindcase\) are not counted/);
  });

  it("leave a window with nothing excluded as it was", () => {
    const same = withExclusions(complete, { items: 0, provenances: [] });
    assert.equal(same.status, "complete");
    assert.equal(partialCoverageWarning(same), null);
  });

  it("never turn an uncovered window into a partial one", () => {
    const none = classifyRedditCoverage({
      newestItemAt: null,
      windowStart: "2026-11-09T16:00:00.000Z",
      windowEnd: "2026-11-10T16:00:00.000Z",
      toleranceSeconds: 900,
    });
    assert.equal(withExclusions(none, { items: 3, provenances: ["mindcase"] }).status, "none");
  });
});

describe("Market Pulse — a zero over an uncovered window is not a measurement", () => {
  it("names the ingestion gap instead of claiming Reddit was quiet", () => {
    const p = assembleMarketPulse({
      timeframe: "24h", snapshot: pulseRow(), now: NOW, staleAfterSeconds: 900, coverage: NONE,
    });
    assert.equal(p.status, "insufficient");
    assert.equal(p.score, null);
    assert.equal(p.label, "No recent Reddit data");
    assert.doesNotMatch(p.description, /No classified ticker mentions on Reddit/);
    assert.match(p.description, /2026-12-17 18:06 UTC/);
    assert.match(p.warning ?? "", /not a measurement of Reddit activity/);
    assert.equal(p.coverage?.status, "none");
  });

  it("keeps the measured wording when ingestion covers the window", () => {
    const complete = classifyRedditCoverage({
      newestItemAt: new Date(NOW.getTime() - 60_000).toISOString(), ...day(NOW.toISOString()), toleranceSeconds: 900,
    });
    const p = assembleMarketPulse({
      timeframe: "24h", snapshot: pulseRow({ itemCount: 12, mentionCount: 3, neutralCount: 3 }),
      now: NOW, staleAfterSeconds: 900, coverage: complete,
    });
    assert.equal(p.label, "Not enough data");
    assert.match(p.description, /Only 3 classified ticker mentions/);
    assert.equal(p.warning, null);
  });

  it("does not touch a scored snapshot's formula output, only flags partial data", () => {
    const partial = classifyRedditCoverage({
      newestItemAt: new Date(NOW.getTime() - 4 * 3_600_000).toISOString(), ...day(NOW.toISOString()), toleranceSeconds: 900,
    });
    const scored = pulseRow({ score: 65, bullishCount: 50, neutralCount: 30, bearishCount: 20, itemCount: 90, mentionCount: 100 });
    const p = assembleMarketPulse({ timeframe: "24h", snapshot: scored, now: NOW, staleAfterSeconds: 900, coverage: partial });
    assert.equal(p.status, "ok");
    assert.equal(p.score, 65);
    assert.match(p.warning ?? "", /^Partial data/);
  });

  it("serves coverage: null when it was not read (backwards compatible)", () => {
    const p = assembleMarketPulse({ timeframe: "24h", snapshot: pulseRow(), now: NOW, staleAfterSeconds: 900 });
    assert.equal(p.coverage, null);
    assert.equal(p.label, "Not enough data");
  });
});

function tickerRow(overrides: Partial<StoredTrendingTicker> = {}): StoredTrendingTicker {
  return {
    symbol: "GME",
    mentionCount: 1,
    stance: "bullish",
    price: null,
    changePct: null,
    providerSocial: "arctic_shift",
    providerMarket: "none",
    isMock: false,
    snapshotAt: OLD_BATCH,
    ...overrides,
  };
}

function stripInput(overrides: Partial<AssembleInput> = {}): AssembleInput {
  return {
    timeframe: "24h",
    limit: 20,
    rows: [tickerRow(), tickerRow({ symbol: "NVDA", stance: "bearish" })],
    quotes: [],
    now: NOW,
    marketOpen: false,
    staleAfterSeconds: 900,
    latestRun: { snapshotAt: LATEST_RUN, rows: 0 },
    coverage: NONE,
    ...overrides,
  };
}

describe("ticker ranking — an empty newest ranking supersedes an older batch", () => {
  it("currentRanking drops the older batch when the newest run wrote no rows", () => {
    const rows = stripInput().rows;
    const current = currentRanking(rows, { snapshotAt: LATEST_RUN, rows: 0 });
    assert.deepEqual(current.rows, []);
    assert.equal(current.snapshotAt, LATEST_RUN);
    assert.equal(current.lastRankingAt, OLD_BATCH);
  });

  it("keeps the stored batch when the newest run wrote it (or reported nothing)", () => {
    const rows = stripInput().rows;
    assert.equal(currentRanking(rows, { snapshotAt: OLD_BATCH, rows: 2 }).rows.length, 2);
    assert.equal(currentRanking(rows, { snapshotAt: LATEST_RUN, rows: null }).rows.length, 2);
    assert.equal(currentRanking(rows, null).rows.length, 2);
    // A batch NEWER than the run (being published right now) is never dropped.
    assert.equal(currentRanking(rows, { snapshotAt: "2026-12-18T00:00:00.000Z", rows: 0 }).rows.length, 2);
  });

  it("tape and Trending agree: empty, no recycled tickers, the gap named", () => {
    const strip = assembleTickerStrip(stripInput());
    assert.deepEqual(strip.data, []);
    assert.equal(strip.meta.status, "empty");
    assert.equal(strip.meta.snapshotAt, LATEST_RUN);
    assert.equal(strip.meta.lastRankingAt, OLD_BATCH);
    assert.equal(strip.meta.coverage?.status, "none");
    assert.match(strip.meta.warning ?? "", /newest stored item was posted 2026-12-17 18:06 UTC/);

    const trending = assembleTrendingTickers(assembleTickerStrip(stripInput({ limit: 5 })), []);
    assert.deepEqual(trending.data, []);
    assert.equal(trending.meta.status, "empty");
  });

  it("still serves a stale (non-empty) newest ranking as stale, unchanged", () => {
    const strip = assembleTickerStrip(stripInput({ latestRun: { snapshotAt: OLD_BATCH, rows: 2 }, coverage: null }));
    assert.equal(strip.meta.status, "stale");
    assert.equal(strip.data.length, 2);
    assert.equal(strip.meta.lastRankingAt, null);
  });
});
