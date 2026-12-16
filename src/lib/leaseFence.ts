import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The fence that stops an EXCLUSIVE job once its lease is gone.
 *
 * A lease (lib/jobRunner.ts#runWithLease) only prevents overlap while the
 * holder actually stops when it loses it. A job cannot be killed from outside,
 * so instead every leased run executes inside this context, carrying an
 * AbortSignal that the runner aborts when the lease is lost (renewal refused)
 * or can no longer be confirmed before it expires. The two places where a
 * stale run could do damage then refuse to proceed:
 *
 *   - provider calls  — `assertProviderCallsAllowed` (config/serviceRole.ts)
 *                       guards each provider method, and every provider HTTP
 *                       client re-checks before EACH attempt (retries
 *                       included), hands the lease to `fetch`
 *                       (`leaseAwareSignal`) and waits out backoff with
 *                       `sleepUnderLease`, so a second instance never pays for
 *                       the same data — not even through a retry;
 *   - database access — every Prisma query (lib/prisma.ts) checks it, so a
 *                       stale run cannot write rows or move a checkpoint
 *                       behind the instance that now owns the job.
 *
 * Outside a leased run (the API, non-exclusive jobs, scripts) there is no
 * signal and the check is a no-op.
 */

/** Thrown by fenced operations after the run's lease was lost. */
export class JobLeaseLostError extends Error {
  readonly jobName: string;

  constructor(jobName: string, reason: string) {
    super(`Job lease for ${jobName} lost (${reason}); run stopped so it cannot overlap another worker instance`);
    this.name = "JobLeaseLostError";
    this.jobName = jobName;
  }
}

const leaseSignal = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` (and everything it awaits) under the lease represented by `signal`. */
export function runUnderLease<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return leaseSignal.run(signal, fn);
}

/**
 * Throw `JobLeaseLostError` if the current run's lease was lost. No-op outside
 * a leased run. Call immediately before any provider request or write.
 */
export function assertJobLeaseHeld(): void {
  leaseSignal.getStore()?.throwIfAborted();
}

/**
 * The signal for ONE provider attempt: its own timeout and, inside a leased
 * run, the lease. Passed to `fetch`, so an in-flight request (and the read of
 * its body) is cancelled the moment the lease is lost instead of completing on
 * behalf of a run that no longer owns the job. Outside a leased run this is
 * just `timeout`.
 */
export function leaseAwareSignal(timeout: AbortSignal): AbortSignal {
  const lease = leaseSignal.getStore();
  return lease ? AbortSignal.any([timeout, lease]) : timeout;
}

/**
 * A retry backoff that respects the lease: refuses to start once the lease is
 * lost, rejects with `JobLeaseLostError` the moment it is lost mid-wait, and
 * re-checks on waking — so a retry loop never sends another request for a run
 * that lost its lease while it slept. Outside a leased run, a plain sleep.
 */
export async function sleepUnderLease(ms: number): Promise<void> {
  const lease = leaseSignal.getStore();
  if (!lease) return new Promise((resolve) => setTimeout(resolve, ms));
  lease.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(lease.reason);
    };
    const timer = setTimeout(() => {
      lease.removeEventListener("abort", onAbort);
      if (lease.aborted) reject(lease.reason);
      else resolve();
    }, ms);
    lease.addEventListener("abort", onAbort, { once: true });
  });
}
