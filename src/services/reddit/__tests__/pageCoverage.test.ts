import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { coverage, tapeConfig } from "../../dashboard/tapeMomentum.js";
import { pageCoverage } from "../redditSync.service.js";
import type { SocialPostItem } from "../../social/socialData.types.js";

/**
 * What a persisted sync page may claim about the community's timeline.
 *
 * Regression (2026-12-20): Arctic Shift returned NOTHING for r/wallstreetbets
 * from 2026-12-17 on. Every empty 30-minute look-back window was recorded as
 * `complete` coverage up to `now`, so the tape's coverage check could chain
 * those empty pages into "48 h fully covered" — a confirmed-zero previous
 * window that would mark every ticker NEW once content arrived again.
 */

const before = new Date("2026-12-20T22:50:47.000Z");
const after = new Date("2026-12-20T22:20:17.000Z");
const item = { id: "x" } as unknown as SocialPostItem;

describe("pageCoverage", () => {
  it("an empty page with unmeasurable lag proves nothing", () => {
    const c = pageCoverage({ after, before }, { items: [], lagSeconds: null, hasMore: false, newestSeenAt: null });
    assert.equal(c.complete, false);
    assert.equal(c.end, c.start);
  });

  it("a short page with rows covers up to `before` minus the measured lag", () => {
    const c = pageCoverage({ after, before }, { items: [item], lagSeconds: 120, hasMore: false, newestSeenAt: before });
    assert.equal(c.complete, true);
    assert.equal(c.start, after.getTime());
    assert.equal(c.end, before.getTime() - 120_000);
  });

  it("a full page covers only up to the newest row seen and is not complete", () => {
    const newest = new Date("2026-12-20T22:30:00.000Z");
    const c = pageCoverage({ after, before }, { items: [item], lagSeconds: 60, hasMore: true, newestSeenAt: newest });
    assert.equal(c.complete, false);
    assert.equal(c.end, newest.getTime());
  });

  it("empty pages can no longer chain into a confirmed 48 h window", () => {
    const now = before.getTime();
    // One empty page per 10 minutes for 49 hours, on both streams.
    const pages = [];
    for (let t = now; t > now - 49 * 3_600_000; t -= 10 * 60_000) {
      const window = { after: new Date(t - 30.5 * 60_000), before: new Date(t) };
      pages.push({
        community: "wallstreetbets",
        ...pageCoverage(window, { items: [], lagSeconds: null, hasMore: false, newestSeenAt: null }),
      });
    }
    const result = coverage([pages, pages], now);
    assert.equal(result.end, 0);
    assert.equal(result.complete, false);
    assert.ok(tapeConfig.period > 0);
  });
});
