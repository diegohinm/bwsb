import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { startJobLoop, type JobLeaseStore, type RunRecorder } from "../jobRunner.js";
import { assertJobLeaseHeld, JobLeaseLostError } from "../leaseFence.js";

/**
 * Cross-instance exclusivity for `exclusive` jobs.
 *
 * Two loops with different `leaseOwner`s stand for the old and the new worker
 * instance during a deploy. The lease store is in memory but has the SAME
 * semantics as the job_leases SQL: take it if free, expired or already ours.
 */

class MemoryLeaseStore implements JobLeaseStore {
  holders = new Map<string, { owner: string; until: number }>();
  acquireCalls = 0;
  renewCalls = 0;
  releaseCalls = 0;

  async acquire(jobName: string, owner: string, ttlMs: number): Promise<boolean> {
    this.acquireCalls += 1;
    const held = this.holders.get(jobName);
    if (held && held.until > Date.now() && held.owner !== owner) return false;
    this.holders.set(jobName, { owner, until: Date.now() + ttlMs });
    return true;
  }

  async renew(jobName: string, owner: string, ttlMs: number): Promise<boolean> {
    this.renewCalls += 1;
    const held = this.holders.get(jobName);
    if (!held || held.owner !== owner) return false;
    held.until = Date.now() + ttlMs;
    return true;
  }

  async release(jobName: string, owner: string): Promise<void> {
    this.releaseCalls += 1;
    if (this.holders.get(jobName)?.owner === owner) this.holders.delete(jobName);
  }
}

type Recorded = Parameters<RunRecorder>[0];
const recorder = () => {
  const rows: Recorded[] = [];
  const record: RunRecorder = async (run) => {
    rows.push(run);
  };
  return { rows, record };
};

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("exclusive jobs across worker instances", () => {
  it("never runs the same job on two instances at once", async () => {
    const leases = new MemoryLeaseStore();
    const { rows, record } = recorder();
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const run = async () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await wait(25);
      active -= 1;
    };

    const common = { name: "refreshMarketQuotes", intervalSeconds: 0.01, initialDelayMs: 0, run, record, leases, exclusive: true };
    const oldInstance = startJobLoop({ ...common, leaseOwner: "old-instance" });
    const newInstance = startJobLoop({ ...common, leaseOwner: "new-instance" });

    await wait(200);
    oldInstance.stop();
    newInstance.stop();
    await wait(40);

    assert.equal(maxActive, 1, "two instances ran the job concurrently");
    assert.ok(runs > 1, "the job must still make progress");
    assert.ok(
      rows.some((r) => r.status === "skipped" && /another worker instance/i.test(r.errorMessage ?? "")),
      "a tick that loses the lease is recorded as skipped",
    );
  });

  it("does not run while another holder's lease is live, and runs once it is released", async () => {
    const leases = new MemoryLeaseStore();
    leases.holders.set("syncRedditPosts", { owner: "other-instance", until: Date.now() + 60_000 });
    const { record } = recorder();
    let runs = 0;

    const loop = startJobLoop({
      name: "syncRedditPosts",
      intervalSeconds: 0.01,
      initialDelayMs: 0,
      run: async () => {
        runs += 1;
      },
      record,
      leases,
      exclusive: true,
      leaseOwner: "this-instance",
    });

    await wait(50);
    assert.equal(runs, 0, "the job ran without its lease");

    await leases.release("syncRedditPosts", "other-instance");
    await wait(50);
    loop.stop();
    assert.ok(runs > 0, "the job must run once the lease is free");
  });

  it("takes over a lease whose holder died (expired)", async () => {
    const leases = new MemoryLeaseStore();
    leases.holders.set("syncWsbBanbets", { owner: "crashed", until: Date.now() - 1 });
    const { record } = recorder();
    let runs = 0;
    const loop = startJobLoop({
      name: "syncWsbBanbets",
      intervalSeconds: 60,
      initialDelayMs: 0,
      run: async () => {
        runs += 1;
      },
      record,
      leases,
      exclusive: true,
      leaseOwner: "survivor",
    });
    await wait(30);
    loop.stop();
    assert.equal(runs, 1);
  });

  it("fails closed: if the lease cannot be read the job does not run and an error is recorded", async () => {
    const { rows, record } = recorder();
    let runs = 0;
    const failingStore: JobLeaseStore = {
      acquire: async () => {
        throw Object.assign(new Error("relation \"job_leases\" does not exist"), { code: "P2010" });
      },
      renew: async () => true,
      release: async () => {},
    };
    const loop = startJobLoop({
      name: "refreshMarketMovers",
      intervalSeconds: 60,
      initialDelayMs: 0,
      run: async () => {
        runs += 1;
      },
      record,
      leases: failingStore,
      exclusive: true,
    });
    await wait(30);
    loop.stop();

    assert.equal(runs, 0, "a paid job must not run without proof of exclusivity");
    assert.equal(rows[0]?.status, "error");
    assert.match(rows[0]?.errorMessage ?? "", /Could not acquire job lease/);
  });

  it("releases the lease after a successful run and after a failed one", async () => {
    for (const outcome of ["success", "failure"] as const) {
      const leases = new MemoryLeaseStore();
      const { rows, record } = recorder();
      const loop = startJobLoop({
        name: `job-${outcome}`,
        intervalSeconds: 60,
        initialDelayMs: 0,
        run: async () => {
          if (outcome === "failure") throw new Error("provider down");
        },
        record,
        leases,
        exclusive: true,
        leaseOwner: "me",
      });
      await wait(30);
      loop.stop();

      assert.equal(leases.releaseCalls, 1, `${outcome}: lease not released`);
      assert.equal(leases.holders.size, 0, `${outcome}: lease still held`);
      assert.equal(rows[0]?.status, outcome === "success" ? "success" : "error");
    }
  });

  it("renews the lease while a long run is in flight", async () => {
    const leases = new MemoryLeaseStore();
    const { rows, record } = recorder();
    const loop = startJobLoop({
      name: "longJob",
      intervalSeconds: 60,
      initialDelayMs: 0,
      // ttl 3s → renewed every 1s; the run lasts ~1.2s.
      leaseTtlMs: 3_000,
      run: () => wait(1_200),
      record,
      leases,
      exclusive: true,
      leaseOwner: "me",
    });
    await wait(1_300);
    loop.stop();
    assert.ok(leases.renewCalls >= 1, "a long run must keep its lease alive");
    assert.equal(leases.releaseCalls, 1);
    assert.equal(rows[0]?.status, "success", "a run that keeps renewing must not be stopped");
  });

  it("stops a run whose lease was taken over: no provider call after the loss, recorded as an error", async () => {
    const name = "syncRedditComments";
    const leases = new MemoryLeaseStore();
    const { rows, record } = recorder();
    // When the old instance's renewal is refused, i.e. when it learns of the loss.
    let lossDetectedAt: number | undefined;
    const renew = leases.renew.bind(leases);
    leases.renew = async (jobName, owner, ttlMs) => {
      const held = await renew(jobName, owner, ttlMs);
      if (!held && owner === "old-instance") lossDetectedAt ??= Date.now();
      return held;
    };

    const calls: { owner: string; at: number }[] = [];
    // A long provider-calling run that, like the real per-community loops,
    // catches failures and carries on. `assertJobLeaseHeld` is what every
    // provider request and every Prisma query does first.
    const providerLoop = (owner: string, durationMs: number) => async () => {
      const end = Date.now() + durationMs;
      while (Date.now() < end) {
        try {
          assertJobLeaseHeld();
          calls.push({ owner, at: Date.now() });
        } catch (err) {
          assert.ok(err instanceof JobLeaseLostError);
        }
        await wait(20);
      }
    };

    // ttl 2s → renewed every 1s.
    const common = { name, intervalSeconds: 60, initialDelayMs: 0, leases, exclusive: true, leaseTtlMs: 2_000 };
    const oldInstance = startJobLoop({
      ...common,
      record,
      leaseOwner: "old-instance",
      run: providerLoop("old-instance", 1_500),
    });
    await wait(300);

    // The old instance's lease lapses (as if it had stalled) and the new
    // instance takes the job over.
    leases.holders.get(name)!.until = Date.now() - 1;
    const newRows = recorder();
    const newInstance = startJobLoop({
      ...common,
      record: newRows.record,
      leaseOwner: "new-instance",
      run: providerLoop("new-instance", 1_000),
    });

    await wait(1_500);
    oldInstance.stop();
    newInstance.stop();

    assert.ok(lossDetectedAt, "the old instance's renewal must have been refused");
    const oldCalls = calls.filter((c) => c.owner === "old-instance");
    assert.ok(oldCalls.length > 0, "the old instance ran before the takeover");
    assert.equal(
      oldCalls.filter((c) => c.at > lossDetectedAt!).length,
      0,
      "the old instance made provider calls after it lost its lease",
    );
    assert.ok(
      calls.some((c) => c.owner === "new-instance" && c.at > lossDetectedAt!),
      "the new lease holder keeps running",
    );
    assert.equal(rows[0]?.status, "error", "a run stopped by lease loss is an error, even if it swallowed it");
    assert.match(rows[0]?.errorMessage ?? "", /lease .* lost \(expired and taken over/i);
    assert.equal(newRows.rows[0]?.status, "success");
    assert.equal(leases.holders.size, 0, "the new instance released its lease; the old one did not delete it");
  });

  it("stops the run before its lease can expire when renewals keep failing", async () => {
    const leases = new MemoryLeaseStore();
    leases.renew = async () => {
      leases.renewCalls += 1;
      throw new Error("Timed out fetching a new connection from the connection pool");
    };
    const { rows, record } = recorder();
    const calls: number[] = [];
    const ttlMs = 2_000;

    const startedAt = Date.now();
    const loop = startJobLoop({
      name: "refreshMarketQuotes",
      intervalSeconds: 60,
      initialDelayMs: 0,
      leaseTtlMs: ttlMs,
      run: async () => {
        // Would keep calling the provider for 3s — past the lease's expiry.
        while (Date.now() - startedAt < 3_000) {
          assertJobLeaseHeld();
          calls.push(Date.now());
          await wait(20);
        }
      },
      record,
      leases,
      exclusive: true,
      leaseOwner: "me",
    });

    // Past the earliest expiry, so an unfenced run would show calls beyond it.
    await wait(2_300);
    loop.stop();

    assert.ok(leases.renewCalls >= 1, "renewal was attempted");
    assert.ok(calls.length > 0);
    // The lease expires at startedAt + ttl at the earliest; the run must have
    // stopped before then, so no other instance can have taken over yet.
    assert.ok(
      Math.max(...calls) < startedAt + ttlMs,
      "the run kept calling the provider after its lease could have expired",
    );
    assert.equal(rows[0]?.status, "error");
    assert.match(rows[0]?.errorMessage ?? "", /could not be renewed before it expires/);
    assert.equal(leases.releaseCalls, 1, "the lease is still released (best effort)");
  });

  it("leaves non-exclusive jobs free of any lease traffic", async () => {
    const leases = new MemoryLeaseStore();
    const { record } = recorder();
    const loop = startJobLoop({
      name: "refreshMarketPulse",
      intervalSeconds: 60,
      initialDelayMs: 0,
      run: async () => {},
      record,
      leases,
    });
    await wait(30);
    loop.stop();
    assert.equal(leases.acquireCalls, 0);
  });
});
