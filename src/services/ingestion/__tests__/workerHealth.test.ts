import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  WORKER_JOB_INTERVAL_SECONDS,
  jobStaleAfterSeconds,
} from "../../../config/workerSchedule.js";
import { WORKER_SILENT_AFTER_SECONDS, assessWorkerHealth } from "../workerHealth.js";

/**
 * Freshness verdicts from worker_runs rows. Pure: no database.
 *
 * Uses jobs that are scheduled under every configuration (refreshMarketPulse,
 * refreshTickerStrip), so the developer's .env cannot change the outcome.
 */

const NOW = new Date("2026-12-15T12:00:00.000Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const pulseStaleAfter = jobStaleAfterSeconds(WORKER_JOB_INTERVAL_SECONDS.refreshMarketPulse);

describe("assessWorkerHealth", () => {
  it("is ok when every job succeeded recently", () => {
    const health = assessWorkerHealth({
      now: NOW,
      latestRuns: [
        { jobName: "refreshMarketPulse", status: "success", finishedAt: ago(30) },
        { jobName: "refreshTickerStrip", status: "success_without_change", finishedAt: ago(60) },
      ],
      lastSuccessByJob: new Map([
        ["refreshMarketPulse", ago(30)],
        ["refreshTickerStrip", ago(60)],
      ]),
    });
    assert.equal(health.status, "ok");
    assert.deepEqual(health.staleJobs, []);
    assert.equal(health.jobs[0]?.stale, false);
    assert.equal(health.jobs[0]?.staleAfterSeconds, pulseStaleAfter);
  });

  it("flags a job whose last HEALTHY run is past its window, even if it keeps running", () => {
    // It still runs (recent `skipped`/`error` rows), but nothing it publishes is fresh.
    const health = assessWorkerHealth({
      now: NOW,
      latestRuns: [{ jobName: "refreshMarketPulse", status: "skipped", finishedAt: ago(10) }],
      lastSuccessByJob: new Map([["refreshMarketPulse", ago(pulseStaleAfter + 1)]]),
    });
    assert.equal(health.status, "degraded");
    assert.deepEqual(health.staleJobs, ["refreshMarketPulse"]);
  });

  it("treats a job that never succeeded as stale", () => {
    const health = assessWorkerHealth({
      now: NOW,
      latestRuns: [{ jobName: "refreshMarketPulse", status: "error", finishedAt: ago(10) }],
      lastSuccessByJob: new Map(),
    });
    assert.equal(health.jobs[0]?.stale, true);
    assert.deepEqual(health.failingJobs, ["refreshMarketPulse"]);
    assert.equal(health.status, "degraded");
  });

  it("reports a failing job whose data is still fresh as degraded, not stale", () => {
    const health = assessWorkerHealth({
      now: NOW,
      latestRuns: [{ jobName: "refreshMarketPulse", status: "error", finishedAt: ago(5) }],
      lastSuccessByJob: new Map([["refreshMarketPulse", ago(300)]]),
    });
    assert.equal(health.jobs[0]?.stale, false);
    assert.deepEqual(health.failingJobs, ["refreshMarketPulse"]);
    assert.equal(health.status, "degraded");
  });

  it("says down when no job has reported for longer than the silent window", () => {
    const health = assessWorkerHealth({
      now: NOW,
      latestRuns: [{ jobName: "refreshMarketPulse", status: "success", finishedAt: ago(WORKER_SILENT_AFTER_SECONDS + 60) }],
      lastSuccessByJob: new Map([["refreshMarketPulse", ago(WORKER_SILENT_AFTER_SECONDS + 60)]]),
    });
    assert.equal(health.status, "down");
    assert.ok((health.silentForSeconds ?? 0) > WORKER_SILENT_AFTER_SECONDS);
  });

  it("says unknown when the worker never reported", () => {
    const health = assessWorkerHealth({ now: NOW, latestRuns: [], lastSuccessByJob: new Map() });
    assert.equal(health.status, "unknown");
  });

  it("does not judge a job it has no cadence for", () => {
    const health = assessWorkerHealth({
      now: NOW,
      latestRuns: [
        { jobName: "refreshMarketPulse", status: "success", finishedAt: ago(30) },
        { jobName: "someRetiredJob", status: "error", finishedAt: ago(30) },
      ],
      lastSuccessByJob: new Map([["refreshMarketPulse", ago(30)]]),
    });
    const retired = health.jobs.find((j) => j.jobName === "someRetiredJob");
    assert.equal(retired?.stale, null);
    assert.equal(retired?.staleAfterSeconds, null);
    assert.equal(health.status, "ok", "an unknown job must not degrade the verdict");
  });
});

describe("jobStaleAfterSeconds", () => {
  it("is three missed runs, never under fifteen minutes", () => {
    assert.equal(jobStaleAfterSeconds(60), 900);
    assert.equal(jobStaleAfterSeconds(600), 1_800);
    assert.equal(jobStaleAfterSeconds(21_600), 64_800);
  });
});
