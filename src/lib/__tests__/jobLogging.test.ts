import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { runJobOnce, startJobLoop, type JobLeaseStore, type RunRecorder } from "../jobRunner.js";
import { assertJobLeaseHeld } from "../leaseFence.js";
import { createLogger, installConsoleBridge, logger, useLoggerForTests } from "../logger.js";

/**
 * Job correlation: every line a job writes — directly, or through console.*
 * via the bridge — carries its jobName and a per-execution jobRunId, and the
 * outcome line (success or failure) is structured and redacted. No database:
 * the worker_runs recorder is injected.
 */

type Line = Record<string, unknown>;
type RecordedRun = Parameters<RunRecorder>[0];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const raw: string[] = [];
const lines = (): Line[] => raw.map((chunk) => JSON.parse(chunk) as Line);
const runs: RecordedRun[] = [];
const record: RunRecorder = async (run) => {
  runs.push(run);
};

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
  runs.length = 0;
});

describe("job log correlation", () => {
  it("stamps jobName and jobRunId on the job's own lines and its outcome line", async () => {
    const ok = await runJobOnce(
      "refreshMarketPulse",
      async () => {
        logger.info({ rows: 3 }, "computed pulse");
        await new Promise((resolve) => setTimeout(resolve, 5));
        console.log("[pulse] legacy console line");
        return { rowsWritten: 3 };
      },
      record,
    );
    assert.equal(ok, true);

    const all = lines();
    const done = all.find((l) => l.msg === "job completed");
    assert.ok(done, raw.join(""));
    assert.match(String(done.jobRunId), UUID);
    assert.equal(done.jobName, "refreshMarketPulse");
    assert.equal(done.status, "success");
    assert.equal(typeof done.durationMs, "number");
    assert.deepEqual(done.metadata, { rowsWritten: 3 });
    assert.equal(done.level, "info");
    assert.equal(done.role, "worker");
    assert.equal(done.service, "yolopulse-bwsb");
    assert.equal(done.environment, "test");

    for (const msg of ["computed pulse", "[pulse] legacy console line"]) {
      const line = all.find((l) => l.msg === msg);
      assert.ok(line, `missing ${msg}`);
      assert.equal(line.jobRunId, done.jobRunId, `${msg} not correlated`);
      assert.equal(line.jobName, "refreshMarketPulse");
    }
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "success");
  });

  it("gives every execution its own jobRunId", async () => {
    await runJobOnce("tick", async () => undefined, record);
    await runJobOnce("tick", async () => undefined, record);
    const ids = lines()
      .filter((l) => l.msg === "job completed")
      .map((l) => l.jobRunId);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
  });

  it("logs a failure at error with a redacted error, and stores the redacted message", async () => {
    const ok = await runJobOnce(
      "syncRedditPosts",
      async () => {
        throw new Error(
          "upstream 401 for api_key=K-secret-1 with Bearer tok-secret-2 user trader@example.com",
        );
      },
      record,
    );
    assert.equal(ok, false);

    const failed = lines().find((l) => l.msg === "job failed");
    assert.ok(failed, raw.join(""));
    assert.equal(failed.level, "error");
    assert.equal(failed.jobName, "syncRedditPosts");
    assert.match(String(failed.jobRunId), UUID);
    assert.equal(failed.status, "error");
    const err = failed.err as Record<string, unknown>;
    assert.match(String(err.message), /upstream 401/);
    assert.match(String(err.stack), /upstream 401/);

    for (const secret of ["K-secret-1", "tok-secret-2", "trader@example.com"]) {
      assert.ok(!raw.join("").includes(secret), `log leaked ${secret}`);
      assert.ok(!String(runs[0].errorMessage).includes(secret), `worker_runs leaked ${secret}`);
    }
    assert.equal(runs[0].status, "error");
  });

  it("logs an overlap skip as a structured warning", async () => {
    let release: (() => void) | undefined;
    const loop = startJobLoop({
      name: "slowJob",
      intervalSeconds: 0.01,
      initialDelayMs: 0,
      record,
      run: () => new Promise<void>((resolve) => (release = resolve)),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    loop.stop();
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const scheduled = lines().find((l) => l.msg === "job scheduled");
    assert.equal(scheduled?.jobName, "slowJob");
    const skipped = lines().filter((l) => l.msg === "job skipped: previous run still active");
    assert.ok(skipped.length > 0, raw.join(""));
    assert.equal(skipped[0].level, "warn");
    assert.equal(skipped[0].jobName, "slowJob");
    // A skipped tick is a run of its own, not part of the one still in flight.
    assert.match(String(skipped[0].jobRunId), UUID);
    const done = lines().find((l) => l.msg === "job completed");
    assert.ok(done, raw.join(""));
    assert.notEqual(skipped[0].jobRunId, done.jobRunId);
  });
});

describe("leased job runs: lease lines carry the run's jobRunId", () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function waitForLine(msg: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!lines().some((l) => l.msg === msg)) {
      if (Date.now() > deadline) throw new Error(`no "${msg}" line: ${raw.join("")}`);
      await wait(10);
    }
  }

  const leaseHeld = (): boolean => {
    try {
      assertJobLeaseHeld();
      return true;
    } catch {
      return false;
    }
  };

  it("correlates renewal failure, lease loss, the failed run and release failure", async () => {
    let renewals = 0;
    const leases: JobLeaseStore = {
      acquire: async () => true,
      // First renewal: a database blip. Second: refused — taken over elsewhere.
      renew: async () => {
        renewals += 1;
        if (renewals === 1) throw new Error("Timed out fetching a new connection");
        return false;
      },
      release: async () => {
        throw new Error("connection reset while releasing");
      },
    };
    const loop = startJobLoop({
      name: "syncRedditComments",
      intervalSeconds: 60,
      initialDelayMs: 0,
      record,
      leases,
      exclusive: true,
      // ttl 3s → renewed every 1s (lost at the 2nd renewal, ~2s); the watchdog
      // would only fire at 2.5s.
      leaseTtlMs: 3_000,
      leaseOwner: "this-instance",
      run: async () => {
        logger.info("comment sweep started");
        // Like the real per-community loops: stops once the fence refuses.
        while (leaseHeld()) await wait(20);
      },
    });
    try {
      await waitForLine("could not release job lease; it will expire", 5_000);
    } finally {
      loop.stop();
    }

    const all = lines();
    const started = all.find((l) => l.msg === "comment sweep started");
    assert.ok(started, raw.join(""));
    assert.match(String(started.jobRunId), UUID);
    for (const msg of [
      "could not renew job lease",
      "job lease lost — stopping the run",
      "job failed",
      "could not release job lease; it will expire",
    ]) {
      const line = all.find((l) => l.msg === msg);
      assert.ok(line, `missing "${msg}": ${raw.join("")}`);
      assert.equal(line.jobName, "syncRedditComments", msg);
      assert.equal(line.jobRunId, started.jobRunId, `"${msg}" is not correlated with its run`);
    }
    assert.equal(runs[0]?.status, "error");
  });

  it("gives a tick that could not take its lease a jobRunId", async () => {
    const unreadable = startJobLoop({
      name: "refreshMarketMovers",
      intervalSeconds: 60,
      initialDelayMs: 0,
      record,
      exclusive: true,
      leases: {
        acquire: async () => {
          throw new Error('relation "job_leases" does not exist');
        },
        renew: async () => true,
        release: async () => {},
      },
      run: async () => undefined,
    });
    const heldElsewhere = startJobLoop({
      name: "syncWsbBanbets",
      intervalSeconds: 60,
      initialDelayMs: 0,
      record,
      exclusive: true,
      leases: { acquire: async () => false, renew: async () => true, release: async () => {} },
      run: async () => undefined,
    });
    await wait(30);
    unreadable.stop();
    heldElsewhere.stop();

    const notRun = lines().find((l) => l.msg === "job not run: could not acquire its lease");
    assert.ok(notRun, raw.join(""));
    assert.equal(notRun.jobName, "refreshMarketMovers");
    assert.match(String(notRun.jobRunId), UUID);

    const skipped = lines().find(
      (l) => l.msg === "job skipped: another worker instance holds its lease",
    );
    assert.ok(skipped, raw.join(""));
    assert.equal(skipped.jobName, "syncWsbBanbets");
    assert.match(String(skipped.jobRunId), UUID);
    assert.notEqual(skipped.jobRunId, notRun.jobRunId);
  });
});
