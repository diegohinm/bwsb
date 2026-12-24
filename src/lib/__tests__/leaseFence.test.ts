import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import {
  assertProviderCallsAllowed,
  providerCallsAllowed,
  ProviderRoleError,
} from "../../config/serviceRole.js";
import { searchComments, newRequestStats } from "../../services/wsb/arcticShiftComments.client.js";
import {
  assertJobLeaseHeld,
  JobLeaseLostError,
  leaseAwareSignal,
  runUnderLease,
  sleepUnderLease,
} from "../leaseFence.js";
import { prisma } from "../prisma.js";

/**
 * The fence an exclusive job runs under (lib/leaseFence.ts): once its lease is
 * lost, the places that cost money or move shared state refuse to proceed —
 * provider requests and database queries. No database and no network: a
 * fenced query is refused before Prisma connects, and fetch is stubbed.
 */

function lostLease(): AbortSignal {
  const controller = new AbortController();
  controller.abort(new JobLeaseLostError("syncWsbBanbets", "expired and taken over by another instance"));
  return controller.signal;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("lease fence", () => {
  it("is a no-op outside a leased run and while the lease is held", async () => {
    assert.doesNotThrow(() => assertJobLeaseHeld());
    await runUnderLease(new AbortController().signal, async () => {
      assert.doesNotThrow(() => assertJobLeaseHeld());
    });
  });

  it("follows the run across awaits and trips once the lease is lost mid-run", async () => {
    const lease = new AbortController();
    await runUnderLease(lease.signal, async () => {
      await new Promise((r) => setTimeout(r, 5));
      assertJobLeaseHeld();
      lease.abort(new JobLeaseLostError("job", "test"));
      await Promise.resolve();
      assert.throws(() => assertJobLeaseHeld(), JobLeaseLostError);
    });
    // Code outside the run is not affected by that run's loss.
    assert.doesNotThrow(() => assertJobLeaseHeld());
  });

  it("refuses every Prisma query of a run that lost its lease, before touching the database", async () => {
    await runUnderLease(lostLease(), async () => {
      await assert.rejects(() => prisma.$queryRaw`SELECT 1`, JobLeaseLostError);
      await assert.rejects(() => prisma.$executeRaw`UPDATE job_leases SET owner = owner`, JobLeaseLostError);
      await assert.rejects(
        () => prisma.redditIngestionCursor.upsert({ where: { id: "x" } as never, create: {} as never, update: {} }),
        JobLeaseLostError,
      );
    });
  });

  it("refuses provider calls of a run that lost its lease", async () => {
    await runUnderLease(lostLease(), async () => {
      // In a provider-capable process the lease is the reason; an API-role
      // process refuses earlier, for its role.
      assert.throws(
        () => assertProviderCallsAllowed("Databento"),
        providerCallsAllowed ? JobLeaseLostError : ProviderRoleError,
      );
    });
  });

  it("does not mistake archive failures for an empty Banbet page", async () => {
    for (const status of [404, 500, 200]) {
      globalThis.fetch = async () => new Response(JSON.stringify({data:null,error:"Technical difficulties"}), {status});
      await assert.rejects(() => searchComments({author:"VisualMod"},newRequestStats()),
        status === 200 ? /invalid data envelope/ : new RegExp(status+" at /api/comments/search"));
    }
  });

  it("stops the archive client before it sends a request once the lease is lost", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;

    // Lease held: the request goes out.
    await runUnderLease(new AbortController().signal, () => searchComments({ author: "VisualMod" }, newRequestStats()));
    assert.equal(requests, 1);

    // Lease lost: refused without a request.
    await runUnderLease(lostLease(), async () => {
      await assert.rejects(() => searchComments({ author: "VisualMod" }, newRequestStats()), JobLeaseLostError);
    });
    assert.equal(requests, 1, "no request may leave after the lease is lost");
  });

  it("gives fetch a signal that aborts on the attempt timeout or on lease loss", async () => {
    const timeout = new AbortController();
    // Outside a lease: the timeout signal, untouched.
    assert.equal(leaseAwareSignal(timeout.signal), timeout.signal);

    const lease = new AbortController();
    await runUnderLease(lease.signal, async () => {
      const signal = leaseAwareSignal(timeout.signal);
      assert.equal(signal.aborted, false);
      lease.abort(new JobLeaseLostError("job", "test"));
      assert.equal(signal.aborted, true);
      assert.ok(signal.reason instanceof JobLeaseLostError);
    });

    await runUnderLease(new AbortController().signal, async () => {
      const own = new AbortController();
      const signal = leaseAwareSignal(own.signal);
      own.abort();
      assert.equal(signal.aborted, true, "the attempt timeout still applies under a lease");
    });
  });

  it("ends a backoff the moment the lease is lost, and refuses to start one after", async () => {
    const lease = new AbortController();
    await runUnderLease(lease.signal, async () => {
      setTimeout(() => lease.abort(new JobLeaseLostError("job", "test")), 5);
      const late = new Promise((resolve) => setTimeout(() => resolve("late"), 1_000).unref());
      await assert.rejects(Promise.race([sleepUnderLease(10_000), late]), JobLeaseLostError);
      await assert.rejects(sleepUnderLease(1), JobLeaseLostError);
    });

    // Held lease, or no lease: an ordinary sleep.
    await runUnderLease(new AbortController().signal, () => sleepUnderLease(1));
    await sleepUnderLease(1);
  });
});
