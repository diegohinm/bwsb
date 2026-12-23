import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertCommentCollectionNotBlocked,
  classifyThreadCursor,
  emptySelectionReport,
  selectionBlockedByFailures,
} from "../syncRedditComments.job.js";

/**
 * worker_runs 2026-12-21/22: the metered comment fallback had 8 candidate
 * threads, all 8 failing Mindcase 422 and never once synced. Between their
 * retries every minute made no request and was recorded `success_without_change`
 * (128 such runs in 3 h beside 54 errors), so the comment stream read as quiet
 * when it was blocked. A tick that requests nothing because EVERY candidate is
 * backing off after failures must be an error; a tick idle on the cadence must
 * stay a quiet success.
 */

const now = new Date("2026-12-22T00:40:00Z");
const later = new Date("2026-12-22T00:50:00Z");
const earlier = new Date("2026-12-22T00:30:00Z");

describe("classifyThreadCursor", () => {
  it("treats a never-synced thread as due", () => {
    assert.equal(classifyThreadCursor(undefined, now), "due");
  });

  it("treats a thread whose next sync has arrived as due, even after failures", () => {
    assert.equal(
      classifyThreadCursor({ nextSyncAt: earlier, isActive: true, consecutiveFailures: 13 }, now),
      "due",
    );
  });

  it("separates a failure backoff from the normal cadence", () => {
    assert.equal(
      classifyThreadCursor({ nextSyncAt: later, isActive: true, consecutiveFailures: 3 }, now),
      "failure_backoff",
    );
    assert.equal(
      classifyThreadCursor({ nextSyncAt: later, isActive: true, consecutiveFailures: 0 }, now),
      "cadence",
    );
  });

  it("reports a retired thread as retired", () => {
    assert.equal(
      classifyThreadCursor({ nextSyncAt: later, isActive: false, consecutiveFailures: 0 }, now),
      "retired",
    );
  });
});

describe("selectionBlockedByFailures", () => {
  it("is blocked only when every candidate is in failure backoff", () => {
    assert.equal(
      selectionBlockedByFailures({ ...emptySelectionReport(), candidates: 8, inFailureBackoff: 8 }),
      true,
    );
    assert.equal(
      selectionBlockedByFailures({
        ...emptySelectionReport(),
        candidates: 8,
        inFailureBackoff: 7,
        notDueYet: 1,
      }),
      false,
    );
  });

  it("is not blocked with no candidates at all (nothing stored to read from)", () => {
    assert.equal(selectionBlockedByFailures(emptySelectionReport()), false);
  });
});

describe("assertCommentCollectionNotBlocked", () => {
  const blockedWsb = {
    ...emptySelectionReport(),
    community: "wallstreetbets",
    candidates: 8,
    inFailureBackoff: 8,
    sampleError: "Mindcase POST /agents/reddit/comments/run -> 422",
  };

  it("throws when no request was made and every routed community is blocked", () => {
    assert.throws(
      () => assertCommentCollectionNotBlocked(0, [blockedWsb], 1),
      (err: Error) =>
        /no request made/.test(err.message) &&
        /8 of 8 candidate thread\(s\) in failure backoff/.test(err.message) &&
        /422/.test(err.message),
    );
  });

  it("does not throw when a request was made this run", () => {
    assert.doesNotThrow(() => assertCommentCollectionNotBlocked(1, [blockedWsb], 1));
  });

  it("does not throw when another routed community was merely idle on the cadence", () => {
    assert.doesNotThrow(() => assertCommentCollectionNotBlocked(0, [blockedWsb], 2));
  });

  it("does not throw on a quiet tick with nothing blocked", () => {
    assert.doesNotThrow(() => assertCommentCollectionNotBlocked(0, [], 1));
  });
});
