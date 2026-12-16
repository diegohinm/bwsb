import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { startJobLoop, type JobLeaseStore, type RunRecorder } from "../jobRunner.js";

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
    const { record } = recorder();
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
