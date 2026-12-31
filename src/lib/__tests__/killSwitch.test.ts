import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pausedUnless, runJobOnce, type RunRecorder } from "../jobRunner.js";

/**
 * The worker's kill switches (REDDIT_ACQUISITION_ENABLED,
 * MARKET_DATA_ACQUISITION_ENABLED, TOURNAMENT_SETTLEMENT_ENABLED) wrap a job:
 * switched off, it does nothing at all, and still records a HEALTHY run so the
 * readiness check does not report a deliberately paused job as stale.
 */
describe("pausedUnless", () => {
  it("returns the job itself while the switch is on", () => {
    const job = async () => ({ fetched: 3 });
    assert.equal(pausedUnless(true, "X_ENABLED", job), job);
  });

  it("never calls the job while the switch is off, and records a healthy no-change run", async () => {
    let calls = 0;
    const job = async () => {
      calls += 1;
      return { fetched: 3 };
    };
    const runs: { status: string; metadata?: Record<string, unknown> }[] = [];
    const record: RunRecorder = async (run) => {
      runs.push(run as unknown as (typeof runs)[number]);
    };
    const ok = await runJobOnce("syncRedditPosts", pausedUnless(false, "REDDIT_ACQUISITION_ENABLED", job), record);
    assert.equal(ok, true);
    assert.equal(calls, 0, "no provider request, no write");
    const finished = runs.at(-1);
    assert.equal(finished?.status, "success_without_change");
    assert.match(String(finished?.metadata?.reason), /REDDIT_ACQUISITION_ENABLED=false/);
    assert.equal(finished?.metadata?.paused, true);
  });
});
