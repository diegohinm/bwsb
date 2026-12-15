import { prisma } from "../lib/prisma.js";

/**
 * Distributed lease per exclusive worker job (table `job_leases`).
 *
 * Raw SQL because the acquire must be ONE atomic statement — "insert the row,
 * or take it over if it is free or already ours" — which Prisma's upsert cannot
 * express with a condition on the existing row. Same pattern as the Arctic
 * Shift lease in workers/reddit/redditWorkerStore.ts. Every value is a bound
 * parameter; `make_interval` takes the duration as one too.
 */

/**
 * Take the lease on `jobName` for `ttlMs`, or return false when another holder
 * has it and it has not expired. Re-acquiring a lease we already hold succeeds.
 */
export async function acquireJobLease(
  jobName: string,
  owner: string,
  ttlMs: number,
): Promise<boolean> {
  const seconds = Math.max(1, Math.ceil(ttlMs / 1000));
  const affected = await prisma.$executeRaw`
    INSERT INTO job_leases (job_name, locked_by, locked_until, updated_at)
    VALUES (${jobName}, ${owner}, now() + make_interval(secs => ${seconds}), now())
    ON CONFLICT (job_name) DO UPDATE
      SET locked_by = EXCLUDED.locked_by,
          locked_until = EXCLUDED.locked_until,
          updated_at = now()
      WHERE job_leases.locked_until IS NULL
         OR job_leases.locked_until < now()
         OR job_leases.locked_by = EXCLUDED.locked_by
  `;
  return affected > 0;
}

/** Extend a lease we hold. False means it expired and someone else took it. */
export async function renewJobLease(
  jobName: string,
  owner: string,
  ttlMs: number,
): Promise<boolean> {
  const seconds = Math.max(1, Math.ceil(ttlMs / 1000));
  const affected = await prisma.$executeRaw`
    UPDATE job_leases
    SET locked_until = now() + make_interval(secs => ${seconds}), updated_at = now()
    WHERE job_name = ${jobName} AND locked_by = ${owner}
  `;
  return affected > 0;
}

/** Free a lease we hold. A lease taken over by another holder is left alone. */
export async function releaseJobLease(jobName: string, owner: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE job_leases
    SET locked_by = NULL, locked_until = NULL, updated_at = now()
    WHERE job_name = ${jobName} AND locked_by = ${owner}
  `;
}
