import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { WorkerRunRow } from "../../../repositories/workerRuns.repository.js";
import { describeSocialIngestion } from "../socialIngestionStatus.js";

/**
 * The status endpoint used to name SOCIAL_DATA_PROVIDER ("mock") as the social
 * provider while every sync run, snapshot and response said "arctic_shift".
 * The provider must come from what the worker recorded; this process's routing
 * is reported beside it and any disagreement is visible.
 */

const NOW = new Date("2026-12-20T23:20:00Z");
const ROUTING = { primary: "arctic_shift", fallback: "mindcase", scope: "api_process" as const };

function run(
  jobName: string,
  status: string,
  finishedAt: string,
  sources?: string[],
  extra: Record<string, unknown> = {},
): WorkerRunRow {
  return {
    jobName,
    workerName: "bwsb-worker",
    status,
    startedAt: finishedAt,
    finishedAt,
    durationMs: 100,
    errorMessage: null,
    metadata: sources ? { sources, ...extra } : { ...extra },
  };
}

const STALE = new Map<string, number | null>([
  ["syncRedditPosts", 900],
  ["syncRedditComments", 900],
]);

const base = {
  snapshot: { provider: "arctic_shift", isMock: false, snapshotAt: "2026-12-20T23:17:40Z" },
  routing: ROUTING,
  staleAfterSecondsByJob: STALE,
  now: NOW,
};

describe("describeSocialIngestion", () => {
  it("names the provider the sync runs recorded, not a config default", () => {
    const s = describeSocialIngestion({
      ...base,
      latestRuns: [
        run("syncRedditPosts", "success", "2026-12-20T23:17:41Z", ["arctic_shift"]),
        run("syncRedditComments", "success", "2026-12-20T23:18:49Z", ["arctic_shift"]),
        run("refreshMarketQuotes", "error", "2026-12-20T23:19:00Z"),
      ],
      lastRunsWithNewItems: [
        run("syncRedditPosts", "success", "2026-12-20T23:17:41Z"),
        run("syncRedditComments", "success", "2026-12-20T23:18:49Z"),
      ],
      newestStoredItemAt: "2026-12-20T23:15:00Z",
    });
    assert.equal(s.provider, "arctic_shift");
    assert.deepEqual(s.observedProviders, ["arctic_shift"]);
    assert.equal(s.isMock, false);
    assert.equal(s.consistent, true);
    assert.equal(s.warning, null);
    assert.equal(s.evidence.length, 2, "only the Reddit sync jobs are evidence");
  });

  it("flags evidence that disagrees with this process's routing", () => {
    const s = describeSocialIngestion({
      ...base,
      routing: { ...ROUTING, fallback: null },
      latestRuns: [run("syncRedditPosts", "success", "2026-12-20T23:17:41Z", ["mindcase"])],
      lastRunsWithNewItems: [run("syncRedditPosts", "success", "2026-12-20T23:17:41Z")],
      snapshot: { provider: "mindcase", isMock: false, snapshotAt: "2026-12-20T23:17:40Z" },
      newestStoredItemAt: "2026-12-20T23:15:00Z",
    });
    assert.equal(s.provider, "mindcase");
    assert.equal(s.consistent, false);
    assert.match(s.warning ?? "", /disagrees/);
  });

  it("flags a snapshot provider the sync runs do not name", () => {
    const s = describeSocialIngestion({
      ...base,
      latestRuns: [run("syncRedditPosts", "success", "2026-12-20T23:17:41Z", ["arctic_shift"])],
      lastRunsWithNewItems: [run("syncRedditPosts", "success", "2026-12-20T23:17:41Z")],
      snapshot: { provider: "mock", isMock: true, snapshotAt: "2026-12-20T23:17:40Z" },
      newestStoredItemAt: null,
    });
    assert.equal(s.consistent, false);
  });

  it("says when healthy runs have stored nothing past the jobs' own stale window", () => {
    // The 2026-12-20 state: success_without_change every minute, nothing new
    // stored since 2026-12-17.
    const s = describeSocialIngestion({
      ...base,
      latestRuns: [
        run("syncRedditPosts", "success_without_change", "2026-12-20T23:17:41Z", ["arctic_shift"]),
        run("syncRedditComments", "success_without_change", "2026-12-20T23:18:49Z", ["arctic_shift"]),
      ],
      lastRunsWithNewItems: [
        run("syncRedditPosts", "success", "2026-12-17T18:12:00Z"),
        run("syncRedditComments", "success", "2026-12-17T18:10:00Z"),
      ],
      newestStoredItemAt: "2026-12-17T18:06:45Z",
    });
    assert.equal(s.provider, "arctic_shift");
    assert.equal(s.consistent, true);
    assert.equal(s.lastSyncWithNewItemsAt, "2026-12-17T18:12:00Z");
    assert.match(s.warning ?? "", /none has stored a new item since 2026-12-17T18:12:00Z/);
    assert.match(s.warning ?? "", /2026-12-17T18:06:45Z/);
  });

  it("takes no provider from a run that made no upstream request", () => {
    // worker_runs 2026-12-21: the comment fallback had no thread to fetch and
    // still logged sources ["mindcase"] with attempts 0, every minute.
    const s = describeSocialIngestion({
      ...base,
      routing: { ...ROUTING, fallback: null },
      latestRuns: [
        run("syncRedditComments", "success_without_change", "2026-12-21T20:25:30Z", ["mindcase"], {
          attempts: 0,
        }),
      ],
      lastRunsWithNewItems: [null, run("syncRedditComments", "success", "2026-12-17T18:07:28Z")],
      newestStoredItemAt: "2026-12-17T18:06:45Z",
      now: new Date("2026-12-21T20:26:00Z"),
    });
    assert.deepEqual(s.observedProviders, []);
    assert.deepEqual(s.evidence[0].sources, []);
    assert.equal(s.evidence[0].requests, 0);
    assert.equal(s.provider, "arctic_shift", "falls back to the snapshot's provider");
    assert.equal(s.consistent, true, "a zero-request claim is not a disagreement");
  });

  it("reports a failing sync and a request-less 'success' instead of a healthy pipeline", () => {
    // The 2026-12-21 state: posts sync errors (Arctic Shift HTTP 530), the
    // comment sync logs success_without_change without requesting anything.
    const s = describeSocialIngestion({
      ...base,
      latestRuns: [
        run("syncRedditPosts", "error", "2026-12-21T20:23:10Z"),
        run("syncRedditComments", "success_without_change", "2026-12-21T20:25:30Z", ["mindcase"], {
          attempts: 0,
        }),
      ],
      lastRunsWithNewItems: [
        run("syncRedditPosts", "success", "2026-12-17T18:12:50Z"),
        run("syncRedditComments", "success", "2026-12-17T18:07:28Z"),
      ],
      newestStoredItemAt: "2026-12-17T18:06:45Z",
      now: new Date("2026-12-21T20:26:00Z"),
    });
    const w = s.warning ?? "";
    assert.match(w, /Reddit sync is failing: syncRedditPosts last run failed at 2026-12-21T20:23:10Z/);
    assert.match(w, /syncRedditComments reported success without making any upstream request/);
    assert.match(w, /No Reddit sync has stored a new item since 2026-12-17T18:12:50Z/);
    assert.match(w, /newest stored item was posted 2026-12-17T18:06:45Z/);
  });

  it("names a failing latest run even inside the stale window", () => {
    const s = describeSocialIngestion({
      ...base,
      latestRuns: [run("syncRedditPosts", "error", "2026-12-20T23:19:00Z")],
      lastRunsWithNewItems: [run("syncRedditPosts", "success", "2026-12-20T23:10:00Z")],
      newestStoredItemAt: "2026-12-20T23:09:00Z",
    });
    assert.match(s.warning ?? "", /syncRedditPosts last run failed/);
    assert.doesNotMatch(s.warning ?? "", /has stored a new item since/);
  });

  it("does not warn inside the stale window", () => {
    const s = describeSocialIngestion({
      ...base,
      latestRuns: [
        run("syncRedditPosts", "success_without_change", "2026-12-20T23:17:41Z", ["arctic_shift"]),
      ],
      lastRunsWithNewItems: [run("syncRedditPosts", "success", "2026-12-20T23:10:00Z")],
      newestStoredItemAt: "2026-12-20T23:09:00Z",
    });
    assert.equal(s.warning, null);
  });

  it("reports no provider and no verdict without any evidence", () => {
    const s = describeSocialIngestion({
      ...base,
      snapshot: { provider: null, isMock: null, snapshotAt: null },
      latestRuns: [],
      lastRunsWithNewItems: [null, null],
      newestStoredItemAt: null,
    });
    assert.equal(s.provider, null);
    assert.equal(s.consistent, null);
    assert.equal(s.isMock, null);
  });
});
