import {
  WORKER_JOB_INTERVAL_SECONDS,
  isWorkerJobScheduled,
  jobStaleAfterSeconds,
  type WorkerJobName,
} from "../../config/workerSchedule.js";

/**
 * Worker health from `worker_runs` alone — the worker publishes no port, so the
 * API answers for it from what every job run records.
 *
 * PURE: the caller reads the rows; this only judges them, so every rule below
 * is unit-tested without a database.
 *
 *   stale    a scheduled job whose last HEALTHY run (success, nothing to do,
 *            market closed) is older than jobStaleAfterSeconds(interval) — its
 *            snapshot is out of date whatever the reason (errors, skips, hang)
 *   failing  the job's most recent run is an error
 *   missing  an expected (scheduled) job with no run recorded at all, while the
 *            worker itself is reporting — it never published, so it is also stale
 *   down     no run of ANY job within WORKER_SILENT_AFTER_SECONDS: the process
 *            is gone or wedged, not just one feed
 */

/** Shortest stale window: the busiest jobs report every minute. */
export const WORKER_SILENT_AFTER_SECONDS = 15 * 60;

export interface LatestRunInput {
  jobName: string;
  status: string;
  finishedAt: string | null;
}

export interface JobFreshness {
  jobName: string;
  lastSuccessAt: string | null;
  /** Null for a job this API does not know the cadence of. */
  staleAfterSeconds: number | null;
  stale: boolean | null;
  failing: boolean;
}

export interface WorkerHealthSummary {
  /** unknown: no run ever recorded; down: silent; degraded: stale/failing jobs. */
  status: "ok" | "degraded" | "down" | "unknown";
  silentForSeconds: number | null;
  staleJobs: string[];
  failingJobs: string[];
  /** Expected jobs with no recorded run; each is also in `staleJobs` and `jobs`. */
  missingJobs: string[];
  jobs: JobFreshness[];
}

function isKnownJob(name: string): name is WorkerJobName {
  return Object.prototype.hasOwnProperty.call(WORKER_JOB_INTERVAL_SECONDS, name);
}

function secondsSince(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? null : Math.max(0, Math.round((now.getTime() - at) / 1000));
}

export function assessWorkerHealth(input: {
  latestRuns: LatestRunInput[];
  /** jobName → finishedAt of its newest healthy run. */
  lastSuccessByJob: ReadonlyMap<string, string>;
  now: Date;
  /**
   * Jobs the worker is supposed to run (config/workerSchedule.ts#scheduledWorkerJobs).
   * One without any row is reported as missing instead of being invisible.
   */
  expectedJobs?: readonly string[];
}): WorkerHealthSummary {
  const { latestRuns, lastSuccessByJob, now, expectedJobs = [] } = input;

  const jobs: JobFreshness[] = latestRuns.map((run) => {
    const lastSuccessAt = lastSuccessByJob.get(run.jobName) ?? null;
    const failing = run.status === "error";
    if (!isKnownJob(run.jobName) || !isWorkerJobScheduled(run.jobName)) {
      return { jobName: run.jobName, lastSuccessAt, staleAfterSeconds: null, stale: null, failing };
    }
    const staleAfterSeconds = jobStaleAfterSeconds(WORKER_JOB_INTERVAL_SECONDS[run.jobName]);
    const age = secondsSince(lastSuccessAt, now);
    return {
      jobName: run.jobName,
      lastSuccessAt,
      staleAfterSeconds,
      stale: age === null || age > staleAfterSeconds,
      failing,
    };
  });

  const newestRun = latestRuns
    .map((r) => r.finishedAt)
    .filter((t): t is string => Boolean(t))
    .sort()
    .at(-1) ?? null;
  const silentForSeconds = secondsSince(newestRun, now);

  // A scheduled job that never wrote a row has never published its snapshot.
  // Only judged while the worker reports at all: a worker that never ran is
  // `unknown`, not a list of every job.
  const reported = new Set(latestRuns.map((r) => r.jobName));
  const missingJobs =
    latestRuns.length === 0
      ? []
      : [...new Set(expectedJobs)].filter(
          (name) => !reported.has(name) && isKnownJob(name) && isWorkerJobScheduled(name),
        );
  for (const name of missingJobs) {
    jobs.push({
      jobName: name,
      lastSuccessAt: null,
      staleAfterSeconds: jobStaleAfterSeconds(WORKER_JOB_INTERVAL_SECONDS[name as WorkerJobName]),
      stale: true,
      failing: false,
    });
  }

  // Only judged jobs count: a disabled or unknown job never degrades health.
  const staleJobs = jobs.filter((j) => j.stale === true).map((j) => j.jobName);
  const failingJobs = jobs
    .filter((j) => j.failing && j.staleAfterSeconds !== null)
    .map((j) => j.jobName);

  let status: WorkerHealthSummary["status"];
  if (latestRuns.length === 0 || silentForSeconds === null) status = "unknown";
  else if (silentForSeconds > WORKER_SILENT_AFTER_SECONDS) status = "down";
  else if (staleJobs.length > 0 || failingJobs.length > 0) status = "degraded";
  else status = "ok";

  return { status, silentForSeconds, staleJobs, failingJobs, missingJobs, jobs };
}
