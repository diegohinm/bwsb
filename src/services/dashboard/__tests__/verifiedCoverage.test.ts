import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StoredTrendingTicker } from "../../../repositories/socialSnapshots.repository.js";
import {
  classifyRedditCoverage,
  partialCoverageWarning,
  withIngestionEvidence,
} from "../redditCoverage.js";
import { assembleTickerStrip } from "../tickerStrip.service.js";
import { assembleTrendingTickers, verifiedFrontier } from "../trendingTickers.service.js";

/**
 * Regressions for the 2026-12-21 dashboard audit (QA-003): Arctic Shift sync
 * failed (HTTP 500) while a Mindcase fallback stored 14 r/wallstreetbets POSTS
 * and no comments. Trending served the resulting ranking as `ok` (newest-item
 * coverage only said "partial" by accident of timing), while the tape hid the
 * same rows as "Ranking unavailable" because the worker had recorded no
 * verified sync frontier. Two views, one snapshot, two verdicts.
 *
 * Now the frontier is part of the ONE coverage verdict both views read.
 */

const END = "2026-12-22T00:01:26.951Z";
const START = new Date(Date.parse(END) - 86_400_000).toISOString();

function coverageAt(newestItemAt: string | null) {
  return classifyRedditCoverage({ newestItemAt, windowStart: START, windowEnd: END, toleranceSeconds: 900 });
}

function row(symbol: string, mentionCount: number): StoredTrendingTicker {
  return {
    symbol, mentionCount, stance: "bullish", price: null, changePct: null,
    providerSocial: "mindcase", providerMarket: "none", isMock: false, snapshotAt: END,
  };
}

describe("withIngestionEvidence", () => {
  it("downgrades a newest-item 'complete' to partial when no sync frontier was verified", () => {
    const c = withIngestionEvidence(coverageAt("2026-12-21T23:59:00.000Z"), { verifiedThrough: null });
    assert.equal(c.status, "partial");
    assert.equal(c.verifiedThrough, null);
  });

  it("downgrades when the verified frontier stops before the window's end", () => {
    const c = withIngestionEvidence(coverageAt("2026-12-21T23:59:00.000Z"), {
      verifiedThrough: "2026-12-21T20:00:00.000Z",
    });
    assert.equal(c.status, "partial");
  });

  it("keeps complete when the frontier reaches the window's end", () => {
    const c = withIngestionEvidence(coverageAt("2026-12-21T23:59:00.000Z"), {
      verifiedThrough: "2026-12-21T23:55:00.000Z",
    });
    assert.equal(c.status, "complete");
  });

  it("never upgrades: none stays none, partial stays partial", () => {
    assert.equal(withIngestionEvidence(coverageAt("2026-12-17T18:06:45.000Z"), { verifiedThrough: END }).status, "none");
    assert.equal(withIngestionEvidence(coverageAt("2026-12-21T21:52:38.000Z"), { verifiedThrough: END }).status, "partial");
  });

  it("does not judge a window the worker does not verify (verifiedThrough absent)", () => {
    const c = withIngestionEvidence(coverageAt("2026-12-21T23:59:00.000Z"), { sample: { posts: 3, comments: 9 } });
    assert.equal(c.status, "complete");
    assert.equal("verifiedThrough" in c, false);
    assert.deepEqual(c.sample, { posts: 3, comments: 9 });
  });
});

describe("partialCoverageWarning", () => {
  it("names every gap: stale newest item, unverified sync and the stored sample", () => {
    const c = withIngestionEvidence(coverageAt("2026-12-21T21:52:38.000Z"), {
      verifiedThrough: null, sample: { posts: 14, comments: 0 },
    });
    const w = partialCoverageWarning(c) ?? "";
    assert.match(w, /^Partial data: /);
    assert.match(w, /reaches only 2026-12-21 21:52 UTC/);
    assert.match(w, /no gap-free sync of posts and comments has been verified/);
    assert.match(w, /14 post\(s\) and 0 comment\(s\)/);
  });

  it("does not claim content stops early when only the frontier is missing", () => {
    const c = withIngestionEvidence(coverageAt("2026-12-21T23:59:00.000Z"), { verifiedThrough: null });
    assert.doesNotMatch(partialCoverageWarning(c) ?? "", /reaches only/);
  });

  it("is null for complete and none", () => {
    assert.equal(partialCoverageWarning(coverageAt("2026-12-21T23:59:00.000Z")), null);
    assert.equal(partialCoverageWarning(coverageAt(null)), null);
  });
});

describe("verifiedFrontier", () => {
  it("is the worker's asOf only for a non-empty tape window", () => {
    assert.equal(verifiedFrontier({ asOf: END, previous: {}, empty: false }), END);
    assert.equal(verifiedFrontier({ asOf: END, previous: {}, empty: true }), null);
    assert.equal(verifiedFrontier({ asOf: null, previous: null, empty: false }), null);
    assert.equal(verifiedFrontier(undefined), null);
  });
});

describe("one verdict for tape and Trending", () => {
  it("rows from an unverified window are served with partial coverage and a warning, not hidden or called complete", () => {
    const coverage = withIngestionEvidence(coverageAt("2026-12-21T23:59:00.000Z"), {
      verifiedThrough: null, sample: { posts: 14, comments: 0 },
    });
    const strip = assembleTickerStrip({
      timeframe: "24h", limit: 20, rows: [row("ANT", 2), row("ASTS", 1)], quotes: [],
      now: new Date(END), marketOpen: false, staleAfterSeconds: 900, coverage,
    });
    const trending = assembleTrendingTickers(strip, []);
    assert.equal(trending.meta.status, "ok");
    assert.equal(trending.meta.coverage?.status, "partial");
    assert.match(trending.meta.warning ?? "", /no gap-free sync/);
    // Mentions are real and still served — the counts are not altered.
    assert.deepEqual(trending.data.map(d => [d.symbol, d.mentionCount, d.rank]), [["ANT", 2, 1], ["ASTS", 1, 2]]);
  });
});
