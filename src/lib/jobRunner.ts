import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import { increment } from "./metrics.js";

import { assertConnectionEnv } from "../config/env.js";
import { WORKER_NAME } from "../config/ingestion.js";
import {
  currentLogContext,
  installConsoleBridge,
  logger,
  redactText,
  withJobRunContext,
} from "./logger.js";
import { disconnectPrisma } from "./prisma.js";
import { JobLeaseLostError, runUnderLease } from "./leaseFence.js";
import {
  recordWorkerRun,
  type WorkerRunStatus,
} from "../repositories/workerRuns.repository.js";
import {
  acquireJobLease,
  releaseJobLease,
  renewJobLease,
} from "../repositories/jobLeases.repository.js";

/**
 * Scheduling primitives for the ingestion worker.
 *
 * Guarantees:
 *   - EVERY execution writes exactly one `worker_runs` row (success or error),
 *     so /api/ingestion/status can report worker health without guessing.
 *   - NO OVERLAP: a tick that fires while the previous run is still in flight is
 *     skipped and logged, never queued. Providers are metered — a slow social
 *     sweep must not stack up behind itself.
 *   - A failing job never crashes the process: errors are caught, recorded and
 *     the loop continues on the next tick.
 *   - Every execution gets a `jobRunId`; it and the `jobName` are stamped on
 *     every log line the job writes (see lib/logger.ts), so one run's lines can
 *     be pulled out of an interleaved worker log.
 *   - EXCLUSIVE jobs (provider-calling ones, opted in by the caller) also hold a
 *     database lease while they run, so two worker INSTANCES — the old and the
 *     new one during a deploy — never run the same job at once. A run that loses
 *     its lease is stopped at its next provider call or database query.
 */

/**
 * What a job returns for the run log. Must not contain secrets.
 *
 * A job may set the reserved `status` key to report a healthy non-default
 * outcome — `success_without_change` (ran fine, nothing to update) or
 * `skipped_market_closed`. Anything else defaults to `success`; failures are
 * signalled by throwing. The key is stripped from the stored metadata.
 */
export type JobMetadata = Record<string, unknown>;

export type JobFn = () => Promise<JobMetadata | void>;

/** Healthy statuses a job may self-report via the reserved `status` key. */
const JOB_REPORTABLE_STATUSES: WorkerRunStatus[] = [
  "success",
  "success_without_change",
  "skipped_market_closed",
];

/** Split a job's return value into its self-reported status and its metadata. */
function splitOutcome(raw: JobMetadata | undefined): {
  status: WorkerRunStatus;
  metadata: JobMetadata | undefined;
} {
  if (!raw) return { status: "success", metadata: undefined };
  const { status, ...metadata } = raw;
  const reported =
    typeof status === "string" &&
    (JOB_REPORTABLE_STATUSES as string[]).includes(status)
      ? (status as WorkerRunStatus)
      : "success";
  return {
    status: reported,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
  };
}

/**
 * Strip anything secret-looking before a message reaches the DB. Same rules as
 * the log (lib/logger.ts#redactText), so worker_runs never holds what the log
 * would have censored.
 */
function sanitize(err: unknown): string {
  return redactText(err instanceof Error ? err.message : String(err));
}

/**
 * Run a job once, timing it and recording the outcome in `worker_runs`.
 * Returns true when the job succeeded. Never throws.
 */
export type RunRecorder = (run: Parameters<typeof recordWorkerRun>[0]) => Promise<void>;

export async function runJobOnce(
  name: string,
  fn: JobFn,
  /** Injectable so the loop's timing behaviour can be tested without a database. */
  record: RunRecorder = safeRecord,
): Promise<boolean> {
  // A caller that already opened this job's run context around its own lease
  // handling (the Reddit worker loop) keeps that jobRunId, so its lease lines
  // and the run's lines share one id. Otherwise this is a run of its own.
  const open = currentLogContext();
  if (open?.jobName === name && open.jobRunId) {
    return executeJob(name, open.jobRunId, fn, record);
  }
  // Everything the job logs — directly, through services, or via console.* —
  // inherits jobName/jobRunId from this context.
  return withJobRunContext(name, (jobRunId) => executeJob(name, jobRunId, fn, record));
}

async function executeJob(
  name: string,
  jobRunId: string,
  fn: JobFn,
  record: RunRecorder,
): Promise<boolean> {
  const startedAt = new Date();
  try {
    const { status, metadata } = splitOutcome((await fn()) ?? undefined);
    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    logger.info(
      { jobName: name, jobRunId, status, durationMs, ...(metadata ? { metadata } : {}) },
      "job completed",
    );
    await record({
      workerName: WORKER_NAME,
      jobName: name,
      status,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs,
      metadata: metadata ?? null,
    });
    return true;
  } catch (err) {
    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    const message = sanitize(err);
    logger.error(
      { jobName: name, jobRunId, status: "error", durationMs, err },
      "job failed",
    );
    await record({
      workerName: WORKER_NAME,
      jobName: name,
      status: "error",
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs,
      errorMessage: message,
    });
    return false;
  }
}

/**
 * Run a job once as a standalone script (`npm run market:refresh`), then close
 * the Prisma pool and exit with the job's outcome.
 *
 * The scheduled path must NOT do this: inside the worker the pool is shared by
 * every loop and stays open until shutdown.
 */
export async function runJobAsScript(name: string, fn: JobFn): Promise<never> {
  // A standalone job is an entrypoint: its output is JSON like the worker's.
  installConsoleBridge();
  // No credentials, no start.
  assertConnectionEnv(name);
  const ok = await runJobOnce(name, fn);
  await disconnectPrisma();
  process.exit(ok ? 0 : 1);
}

/**
 * Record a run without ever letting a logging failure take down the worker —
 * a database blip must not turn into a crash loop.
 */
async function safeRecord(run: Parameters<typeof recordWorkerRun>[0]): Promise<void> {
  try {
    await recordWorkerRun(run);
  } catch (err) {
    logger.error({ jobName: run.jobName, err }, "could not write worker_runs row");
  }
}

/** Counted so a skipped tick is visible on /health/metrics, not only in logs. */
function countOverlapSkip(): void {
  increment("mindcase_sync_skipped_overlap_total");
}

export interface JobLoopHandle {
  name: string;
  /** Stop scheduling. An in-flight run is awaited by the caller if needed. */
  stop: () => void;
  /** True while a run is in flight. */
  isRunning: () => boolean;
}

/** Where exclusive jobs keep their lease. Injectable so tests need no database. */
export interface JobLeaseStore {
  acquire(jobName: string, owner: string, ttlMs: number): Promise<boolean>;
  renew(jobName: string, owner: string, ttlMs: number): Promise<boolean>;
  release(jobName: string, owner: string): Promise<void>;
}

const databaseLeaseStore: JobLeaseStore = {
  acquire: acquireJobLease,
  renew: renewJobLease,
  release: releaseJobLease,
};

/** This process as a lease holder: unique per process, readable in the table. */
export const LEASE_OWNER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

/**
 * Lease lifetime. Renewed every third of it while the job runs, so a long job
 * keeps it; a holder that crashed (or was killed by the shutdown deadline)
 * frees the job on its own within this long.
 */
export const DEFAULT_LEASE_TTL_MS = 120_000;

/**
 * Run `name` only if this process can take its lease; otherwise record why the
 * tick did nothing. The lease is released when the run ends, whatever its
 * outcome.
 *
 * FAILS CLOSED: if the lease cannot be read (database down, migration missing),
 * the job does NOT run. Running it would risk paying a provider twice; skipping
 * costs one interval of freshness, and the error row makes the cause visible on
 * /api/ingestion/status.
 *
 * Also fails closed WHILE RUNNING: a run whose lease is lost, or can no longer
 * be renewed in time, is fenced off from providers and the database and is
 * recorded as an error (see below and lib/leaseFence.ts).
 *
 * Called inside the tick's run context: every lease line below — acquisition,
 * renewal, loss, release — carries the same `jobRunId` as the run's own lines.
 */
async function runWithLease(
  name: string,
  jobRunId: string,
  run: JobFn,
  record: RunRecorder,
  leases: JobLeaseStore,
  ttlMs: number,
  owner: string,
): Promise<void> {
  let acquired: boolean;
  const acquiredAt = Date.now();
  try {
    acquired = await leases.acquire(name, owner, ttlMs);
  } catch (err) {
    logger.error(
      { jobName: name, jobRunId, status: "error", err },
      "job not run: could not acquire its lease",
    );
    const now = new Date().toISOString();
    await record({
      workerName: WORKER_NAME,
      jobName: name,
      status: "error",
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      errorMessage: `Could not acquire job lease: ${sanitize(err)}`,
    });
    return;
  }

  if (!acquired) {
    logger.info(
      { jobName: name, jobRunId, status: "skipped" },
      "job skipped: another worker instance holds its lease",
    );
    const now = new Date().toISOString();
    await record({
      workerName: WORKER_NAME,
      jobName: name,
      status: "skipped",
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      errorMessage: "Another worker instance is running this job",
    });
    return;
  }

  // LOSING THE LEASE STOPS THE RUN. Once the lease is gone another instance may
  // take the job, so this run is aborted: the fence (lib/leaseFence.ts) then
  // refuses its next provider call and database query, and the run ends as an
  // error. Two ways to lose it:
  //   - a renewal is refused: the lease expired and someone else holds it;
  //   - renewals keep failing (database blip): the watchdog aborts at
  //     `marginMs` before the last confirmed expiry, i.e. while the lease is
  //     still ours, so no other instance can have started yet.
  // Expiry is measured from BEFORE each confirming call, so the local estimate
  // is never later than the database's own `expires_at`.
  const lease = new AbortController();
  const lose = (reason: string): void => {
    if (lease.signal.aborted) return;
    logger.error({ jobName: name, jobRunId, reason }, "job lease lost — stopping the run");
    lease.abort(new JobLeaseLostError(name, reason));
  };
  const renewEveryMs = Math.max(1_000, Math.floor(ttlMs / 3));
  const marginMs = Math.floor(renewEveryMs / 2);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const confirmedUntil = (expiresAt: number): void => {
    clearTimeout(watchdog);
    watchdog = setTimeout(
      () => lose("could not be renewed before it expires"),
      Math.max(0, expiresAt - marginMs - Date.now()),
    );
    watchdog.unref?.();
  };
  confirmedUntil(acquiredAt + ttlMs);

  const renewal = setInterval(() => {
    const attemptedAt = Date.now();
    leases.renew(name, owner, ttlMs).then(
      (held) => {
        if (lease.signal.aborted) return;
        if (held) confirmedUntil(attemptedAt + ttlMs);
        else lose("expired and taken over by another instance");
      },
      (err: unknown) => logger.warn({ jobName: name, jobRunId, err }, "could not renew job lease"),
    );
  }, renewEveryMs);
  renewal.unref?.();

  try {
    await executeJob(
      name,
      jobRunId,
      async () => {
        const outcome = await runUnderLease(lease.signal, run);
        // A job that caught the fence's error and "finished" anyway did not
        // finish: whatever it skipped after the loss is not done.
        lease.signal.throwIfAborted();
        return outcome;
      },
      record,
    );
  } finally {
    clearInterval(renewal);
    clearTimeout(watchdog);
    try {
      await leases.release(name, owner);
    } catch (err) {
      // Not fatal: the lease expires on its own after ttlMs.
      logger.warn(
        { jobName: name, jobRunId, err },
        "could not release job lease; it will expire",
      );
    }
  }
}

/**
 * Start a job on a fixed interval. The first run fires immediately (after an
 * optional stagger) so a fresh deploy fills the tables without waiting a full
 * interval.
 */
/**
 * A job behind a kill switch. Switched off it still runs on its schedule and
 * records a healthy run (so it is not reported as stale), but does nothing:
 * no provider request, no write. `flag` names the switch in the run log.
 */
export function pausedUnless(enabled: boolean, flag: string, run: JobFn): JobFn {
  if (enabled) return run;
  return async () => ({ status: "success_without_change", paused: true, reason: `${flag}=false: paused by its kill switch` });
}

export function startJobLoop(options: {
  name: string;
  intervalSeconds: number;
  run: JobFn;
  /** Delay the first execution, used to stagger jobs on boot. */
  initialDelayMs?: number;
  /** Injectable run recorder — tests supply a no-op instead of a database. */
  record?: RunRecorder;
  /**
   * Hold a database lease while running, so overlapping worker instances never
   * run this job concurrently. For jobs that call a paid/rate-limited provider
   * or advance a shared checkpoint; pure DB derivations do not need it.
   */
  exclusive?: boolean;
  /** Injectable lease store (tests); defaults to the job_leases table. */
  leases?: JobLeaseStore;
  /** Lease lifetime; see DEFAULT_LEASE_TTL_MS. */
  leaseTtlMs?: number;
  /** Lease holder identity; tests use two to stand for two worker instances. */
  leaseOwner?: string;
}): JobLoopHandle {
  const {
    name,
    intervalSeconds,
    run,
    initialDelayMs = 0,
    record = safeRecord,
    exclusive = false,
    leases = databaseLeaseStore,
    leaseTtlMs = DEFAULT_LEASE_TTL_MS,
    leaseOwner = LEASE_OWNER,
  } = options;
  let running = false;
  let stopped = false;

  // Each tick is one run with one jobRunId, opened BEFORE the overlap check and
  // the lease: a skipped tick, every lease line and the job's own lines are all
  // correlated by it.
  const tick = (): Promise<void> =>
    withJobRunContext(name, (jobRunId) => runTick(jobRunId));

  const runTick = async (jobRunId: string): Promise<void> => {
    if (stopped) return;
    if (running) {
      // Previous run still in flight — skip this tick rather than pile up.
      //
      // THIS IS A COST GUARD, not just tidiness. A comment sync that takes 80
      // seconds under a 60-second timer would otherwise have two runs in flight,
      // both buying the same rows from the same threads — the overlap would be
      // billed twice and neither run's checkpoint would reflect the other's.
      //
      // IN-PROCESS ONLY. It protects one worker against itself. Two worker
      // instances each keep their own `running` flag; for the jobs where that
      // matters (`exclusive`), the database lease in runWithLease closes the
      // gap across processes.
      countOverlapSkip();
      logger.warn(
        { jobName: name, jobRunId, status: "skipped" },
        "job skipped: previous run still active",
      );
      await record({
        workerName: WORKER_NAME,
        jobName: name,
        status: "skipped",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        errorMessage: "Previous run still active",
      });
      return;
    }
    running = true;
    try {
      if (exclusive) {
        await runWithLease(name, jobRunId, run, record, leases, leaseTtlMs, leaseOwner);
      } else {
        await executeJob(name, jobRunId, run, record);
      }
    } finally {
      running = false;
    }
  };

  const interval = setInterval(() => void tick(), intervalSeconds * 1000);
  // Don't keep the event loop alive purely for the timer during shutdown.
  interval.unref?.();
  const firstRun = setTimeout(() => void tick(), initialDelayMs);
  firstRun.unref?.();

  logger.info({ jobName: name, intervalSeconds }, "job scheduled");

  return {
    name,
    stop: () => {
      stopped = true;
      clearInterval(interval);
      clearTimeout(firstRun);
    },
    isRunning: () => running,
  };
}

/** True when `importMetaUrl`'s module was executed directly (not imported). */
export function isMainModule(importMetaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return importMetaUrl === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}
