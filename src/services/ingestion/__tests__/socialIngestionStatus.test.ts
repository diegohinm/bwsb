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

function run(jobName: string, status: string, finishedAt: string, sources?: string[]): WorkerRunRow {
  return {
    jobName,
    workerName: "bwsb-worker",
    status,
    startedAt: finishedAt,
    finishedAt,
    durationMs: 100,
    errorMessage: null,
    metadata: sources ? { sources } : {},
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
