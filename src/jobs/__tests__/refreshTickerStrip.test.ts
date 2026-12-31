import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import type { StoredQuote } from "../../repositories/marketSnapshots.repository.js";
import type { SocialPostItem } from "../../services/social/socialData.types.js";
import { buildTrendingRows, rankTrending, realSocialItems } from "../refreshTickerStrip.job.js";
import { useTestRedditPolicy } from "../../services/social/__tests__/redditPolicyFixture.js";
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
 * The worker half of the ticker strip: what gets counted as a mention and what
 * gets recorded as a price. Pure — the job's database reads are passed in.
 */

let seq = 0;
function item(overrides: Partial<SocialPostItem> = {}): SocialPostItem {
  seq += 1;
  return {
    id: `t${seq}`,
    provider: "arctic_shift",
    source: "arctic_shift",
    subreddit: "wallstreetbets",
    type: "comment",
    createdAt: "2026-11-10T15:00:00.000Z",
    tickers: ["NVDA"],
    sentiment: "neutral",
    stance: "neutral",
    confidence: 0.5,
    isScreenshot: false,
    ...overrides,
  };
}

function quote(overrides: Partial<StoredQuote> = {}): StoredQuote {
  return {
    symbol: "NVDA",
    assetType: "equity",
    provider: "databento",
    source: "databento",
    displayMode: "delayed",
    session: "regular",
    price: 196.1,
    change: null,
    changePct: -5.11,
    volume: null,
    timestamp: "2026-11-10T15:44:00.000Z",
    observedAt: "2026-11-10T15:44:00.000Z",
    isMock: false,
    isDelayed: true,
    delayMinutes: 15,
    storedAt: "2026-11-10T15:59:00.000Z",
    ...overrides,
  };
}

describe("refreshTickerStrip — counting", () => {
  it("excludes inactive history even when it would dominate the ranking", () => {
    const ranking = rankTrending([
      item({ tickers: ["NVDA"] }),
      item({ subreddit: "stocks", tickers: ["NVDA", "OLD"] }),
      item({ subreddit: "options", tickers: ["OLD"] }),
    ], "24h");
    assert.deepEqual(ranking.top.map((row) => row.symbol), ["NVDA"]);
    assert.equal(ranking.real.length, 1);
  });

  it("counts only providers permitted analytics, and stamps only what it counted", () => {
    const undo = useTestRedditPolicy({ providers: ["arctic_shift"] });
    try {
      const items = [
        item({ id: "a", provider: "arctic_shift", tickers: ["NVDA"] }),
        item({ id: "m1", provider: "mindcase", tickers: ["GME"] }),
        item({ id: "m2", provider: "mindcase", tickers: ["GME"] }),
      ];
      assert.deepEqual(realSocialItems(items).map((i) => i.id), ["a"]);
      const ranking = rankTrending(items, "24h");
      assert.deepEqual(ranking.top.map((t) => t.symbol), ["NVDA"], "GME is not ranked from excluded records");
      const rows = buildTrendingRows(ranking, [], "24h");
      assert.deepEqual([...new Set(rows.map((r) => r.providerSocial))], ["arctic_shift"]);
    } finally {
      undo();
      restoreRedditPolicy = useTestRedditPolicy({ providers: ["arctic_shift", "mindcase", "mock"] });
    }
  });

  it("never counts mock-provider content as a mention", () => {
    const items = [
      item({ tickers: ["NVDA"] }),
      item({ provider: "mock", tickers: ["FAKE"] }),
      item({ provider: "mock", tickers: ["FAKE"] }),
    ];
    assert.equal(realSocialItems(items).length, 1);

    const ranking = rankTrending(items, "24h");
    assert.deepEqual(
      ranking.top.map((t) => t.symbol),
      ["NVDA"],
    );
  });

  it("ranks nothing when only mock content exists — no demo tape is produced", () => {
    const ranking = rankTrending([item({ provider: "mock" })], "24h");
    assert.deepEqual(ranking.top, []);
    assert.deepEqual(buildTrendingRows(ranking, [quote()], "24h"), []);
  });

  it("ranks by mention volume across real content", () => {
    const items = [
      item({ tickers: ["SPY"] }),
      item({ tickers: ["NVDA"] }),
      item({ tickers: ["NVDA"] }),
    ];
    const rows = buildTrendingRows(rankTrending(items, "24h"), [], "24h");
    assert.deepEqual(
      rows.map((r) => [r.symbol, r.mentionCount]),
      [
        ["NVDA", 2],
        ["SPY", 1],
      ],
    );
  });
});

describe("refreshTickerStrip — prices and provenance", () => {
  it("records a real quote with its provider", () => {
    const [row] = buildTrendingRows(rankTrending([item()], "24h"), [quote()], "24h");
    assert.equal(row.price, 196.1);
    assert.equal(row.changePct, -5.11);
    assert.equal(row.providerMarket, "databento");
    assert.equal(row.providerSocial, "arctic_shift");
    assert.equal(row.isMock, false);
  });

  it("records a missing quote as unknown — not as demo data", () => {
    const [row] = buildTrendingRows(rankTrending([item()], "24h"), [], "24h");
    assert.equal(row.price, null);
    assert.equal(row.changePct, null);
    assert.equal(row.providerMarket, "none");
    assert.equal(row.isMock, false);
  });

  it("never attaches a mock quote", () => {
    const [row] = buildTrendingRows(
      rankTrending([item()], "24h"),
      [quote({ isMock: true, provider: "mock", price: 123.45 })],
      "24h",
    );
    assert.equal(row.price, null);
    assert.equal(row.providerMarket, "none");
  });

  it("names every real social provider that contributed", () => {
    const items = [item({ provider: "mindcase" }), item({ provider: "arctic_shift" })];
    const [row] = buildTrendingRows(rankTrending(items, "24h"), [], "24h");
    assert.equal(row.providerSocial, "arctic_shift+mindcase");
  });
});
