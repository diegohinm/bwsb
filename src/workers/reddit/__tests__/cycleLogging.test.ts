import { FakeClock, memoryStore, testRedditConfig, type MemoryStore } from "./workerTestKit.js";

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { buildArcticShiftWorkerConfig } from "../../../config/reddit.config.js";
import { runJobOnce, type RunRecorder } from "../../../lib/jobRunner.js";
import { createLogger, installConsoleBridge, useLoggerForTests } from "../../../lib/logger.js";
import { ArcticShiftRateGuard } from "../arcticShiftRateGuard.js";
import { ArcticShiftScheduler } from "../arcticShiftScheduler.js";
import { createArcticShiftWorker, type CycleMetrics } from "../arcticShiftWorker.js";

/**
 * Reddit worker log correlation: one jobRunId per cycle, opened before the
 * lease, so the lease lines (skip, release failure) and the cycle's own lines —
 * its console.* output through the bridge and the runJobOnce outcome line —
 * share it. No database, no network: in-memory store, fake page, fake clock.
 */

type Line = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CYCLE = "arcticShiftCycle";

const raw: string[] = [];
const lines = (): Line[] => raw.map((chunk) => JSON.parse(chunk) as Line);
const record: RunRecorder = async () => {};
const restore: Array<() => void> = [];

before(() => {
  restore.push(
    useLoggerForTests(
      createLogger({
        level: "trace",
        base: { service: "yolopulse-bwsb", role: "worker", environment: "test" },
        destination: { write: (chunk: string) => void raw.push(chunk) },
      }),
    ),
  );
  restore.push(installConsoleBridge());
});

after(() => {
  while (restore.length > 0) restore.pop()!();
});

beforeEach(() => {
  raw.length = 0;
});

function worker(store: MemoryStore) {
  const clock = new FakeClock();
  const config = testRedditConfig();
  return createArcticShiftWorker({
    store,
    scheduler: new ArcticShiftScheduler({ store, subreddits: config.subreddits }),
    guard: new ArcticShiftRateGuard({
      workerName: "arctic-shift-posts",
      store,
      now: clock.now,
      sleep: clock.sleep,
      minIntervalMs: config.pollIntervalMs,
    }),
    config,
    workerConfig: buildArcticShiftWorkerConfig({ ARCTIC_SHIFT_MAX_RETRIES: "3" }),
    now: clock.now,
    sleep: clock.sleep,
    instanceId: "this-instance",
    fetchPage: async (input) => ({
      posts: [],
      receivedCount: 0,
      hasMore: false,
      after: input.after,
      before: input.before,
      limit: input.limit ?? 100,
    }),
    persist: async (posts) => ({ insertedCount: posts.length, updatedCount: 0, failedCount: 0 }),
    // As startArcticShiftWorker.ts wires it: one runJobOnce per cycle.
    recordRun: async (name, run) => {
      let metrics: CycleMetrics | null = null;
      await runJobOnce(
        name,
        async () => {
          metrics = await run();
          return { subreddit: metrics.subreddit };
        },
        record,
      );
      return metrics;
    },
  });
}

describe("Reddit worker cycle correlation", () => {
  it("stamps one jobRunId on the cycle, its outcome and its lease-release failure", async () => {
    const store = memoryStore();
    store.releaseLease = async () => {
      throw new Error("connection reset while releasing");
    };

    await worker(store).runOnce();

    const all = lines();
    const outcome = all.find((l) => l.msg === "job completed" || l.msg === "job failed");
    assert.ok(outcome, raw.join(""));
    assert.equal(outcome.jobName, CYCLE);
    assert.match(String(outcome.jobRunId), UUID);

    const release = all.find((l) => String(l.msg).includes("could not release the lease"));
    assert.ok(release, raw.join(""));
    assert.equal(release.level, "error");
    assert.equal(release.jobName, CYCLE);
    assert.equal(release.jobRunId, outcome.jobRunId, "release failure is not correlated");

    // Every line of the cycle, bridged console.* included, is the same run.
    const cycleLines = all.filter((l) => l.jobName === CYCLE);
    assert.ok(cycleLines.length >= 3, raw.join(""));
    assert.deepEqual(new Set(cycleLines.map((l) => l.jobRunId)), new Set([outcome.jobRunId]));
    assert.equal(all.filter((l) => l.jobRunId === undefined).length, 0, raw.join(""));
  });

  it("gives every cycle its own jobRunId", async () => {
    const reddit = worker(memoryStore());
    await reddit.runOnce();
    await reddit.runOnce();
    const ids = lines()
      .filter((l) => l.msg === "job completed" || l.msg === "job failed")
      .map((l) => l.jobRunId);
    assert.equal(ids.length, 2, raw.join(""));
    assert.notEqual(ids[0], ids[1]);
  });

  it("stamps a jobRunId on a cycle skipped because another instance holds the lease", async () => {
    const store = memoryStore();
    store.leaseHolder = "another-render-instance";

    assert.equal(await worker(store).runOnce(), null);

    const skipped = lines().find((l) => String(l.msg).includes("Another instance holds the worker lease"));
    assert.ok(skipped, raw.join(""));
    assert.equal(skipped.level, "warn");
    assert.equal(skipped.jobName, CYCLE);
    assert.match(String(skipped.jobRunId), UUID);
  });
});
