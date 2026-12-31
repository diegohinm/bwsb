import { env } from "../../config/env.js";
import { SERVICE_ROLE } from "../../config/serviceRole.js";
import { memoryCache } from "../cache/memoryCache.js";
import {
  readLatestRunPerJob,
  readLastRunWithStatus,
  readLastSuccess,
  readLastSuccessPerJob,
  readRecentErrors,
} from "../../repositories/workerRuns.repository.js";
import { assessWorkerHealth } from "../ingestion/workerHealth.js";
import {
  REDDIT_SYNC_JOBS,
  describeSocialIngestion,
  type SocialIngestionRouting,
} from "../ingestion/socialIngestionStatus.js";
import { scheduledWorkerJobs } from "../../config/workerSchedule.js";
import { readLatestPulseMeta } from "../../repositories/socialSnapshots.repository.js";
import { FALLBACK_SOURCE, PRIMARY_SOURCE } from "../reddit/redditSourceRouter.js";
import { newestRedditItemAt } from "../dashboard/redditCoverage.js";
import {
  getStoredSubredditPulse,
  getStoredTickerSocialFeed,
} from "./pulseRead.service.js";
import { PULSE_TIMEFRAMES } from "./socialData.types.js";
import type {
  PulseTimeframe,
  SocialContentType,
  SocialFeedSort,
  SocialProviderStatus,
  SocialSentiment,
  PublicSubredditPulseResponse,
  PublicTickerSocialFeedResponse,
} from "./socialData.types.js";

/**
 * Social data access point for the API.
 *
 * TWO-PROCESS ARCHITECTURE. Since the ingestion worker was split out, this
 * module reads the DATABASE only:
 *
 *   bwsb-worker  →  Mindcase → normalize → social_posts / social_comments /
 *                   subreddit_pulse_snapshots            (jobs/refreshSocialPulse)
 *   bwsb-api     →  THIS module → assembled response      (reads only)
 *
 * No route in the API can trigger a provider call: the provider itself refuses
 * one when SERVICE_ROLE=api (see config/serviceRole.ts), and nothing here calls
 * it. Rate-limit handling, retries and 429 backoff live in the provider, which
 * only the worker drives.
 *
 * Responses carry the WORKER'S snapshot time as `updatedAt`, plus provider /
 * source / isMock, so the UI always shows how fresh the data is and whether it
 * is demo.
 */

/**
 * Cross-subreddit pulse. Reads stored snapshots; never calls a provider — a
 * community filter narrows a DATABASE query, it never triggers ingestion.
 */
export async function getSubredditPulse(params: {
  timeframe: PulseTimeframe;
  q?: string;
  subreddits?: readonly string[];
}): Promise<PublicSubredditPulseResponse> {
  return getStoredSubredditPulse(params);
}

/** Ticker social feed. Reads stored items; never calls a provider. */
export async function getTickerSocialFeed(params: {
  ticker: string;
  timeframe: PulseTimeframe;
  q?: string;
  type?: SocialContentType | "all";
  sentiment?: SocialSentiment | "all";
  subreddit?: string | "all";
  sort?: SocialFeedSort;
}): Promise<PublicTickerSocialFeedResponse> {
  return getStoredTickerSocialFeed(params);
}

/** The Reddit ingestion routing as THIS process's environment describes it. */
function socialIngestionRouting(): SocialIngestionRouting {
  return {
    primary: PRIMARY_SOURCE,
    fallback: env.MINDCASE_FALLBACK_ENABLED ? FALLBACK_SOURCE : null,
    scope: "api_process",
  };
}

/**
 * Configured Reddit ingestion provider. Config-only (no network, no DB).
 *
 * Describes the Reddit SOURCE ROUTER — the only thing that collects Reddit data
 * (services/reddit/redditSourceRouter.ts): Arctic Shift as primary, needing no
 * credentials, and the metered Mindcase fallback when MINDCASE_FALLBACK_ENABLED.
 *
 * It used to report the `SOCIAL_DATA_PROVIDER` factory (default "mock"). That
 * variable no longer selects what is ingested — the router replaced it — so the
 * status said "mock" while every stored row, snapshot and response said
 * "arctic_shift". Which provider the worker ACTUALLY used, from its own run
 * records, is in `/api/ingestion/status` → `socialIngestion`.
 */
export async function getSocialProviderStatus(): Promise<SocialProviderStatus> {
  const routing = socialIngestionRouting();
  return {
    provider: routing.primary as SocialProviderStatus["provider"],
    status: "ready",
    source: routing.primary,
    networkAccess: false,
    message:
      `Reddit ingestion router: primary=${routing.primary} (no credentials required), ` +
      `fallback=${routing.fallback ?? "disabled"} — as configured for this API process; the ` +
      `worker uses its own environment. This process reads stored data only. ` +
      `Ingestion health: /api/ingestion/status.`,
    updatedAt: new Date().toISOString(),
  };
}

/** Jobs whose health is surfaced on the status endpoint. */
const MARKET_JOBS = ["refreshMarketQuotes", "refreshMarketMovers"] as const;
const SOCIAL_JOBS = ["refreshSocialPulse", "refreshTickerStrip"] as const;

/**
 * GET /api/ingestion/status payload — worker health from `worker_runs` plus the
 * freshest snapshot timestamps. No secrets, no provider calls.
 *
 * `worker.status` / `staleJobs` / `failingJobs` and the per-job `lastSuccessAt`
 * / `stale` fields are the freshness verdict (services/ingestion/workerHealth):
 * every snapshot is written by a job, so a job past its stale window means its
 * snapshot is stale.
 */
export async function getIngestionStatus() {
  const [social, latestRuns, recentErrors, lastSuccessByJob] = await Promise.all([
    getSocialProviderStatus(),
    readLatestRunPerJob(),
    readRecentErrors(5),
    readLastSuccessPerJob(),
  ]);
  const health = assessWorkerHealth({
    latestRuns,
    lastSuccessByJob,
    now: new Date(),
    expectedJobs: scheduledWorkerJobs(),
  });
  const freshnessByJob = new Map(health.jobs.map((j) => [j.jobName, j]));

  const [marketSuccesses, socialSuccesses, pulseMetas, syncRunsWithNewItems, newestItemAt] =
    await Promise.all([
      Promise.all(MARKET_JOBS.map((j) => readLastSuccess(j))),
      Promise.all(SOCIAL_JOBS.map((j) => readLastSuccess(j))),
      Promise.all(PULSE_TIMEFRAMES.map((tf) => readLatestPulseMeta(tf))),
      Promise.all(REDDIT_SYNC_JOBS.map((j) => readLastRunWithStatus(j, "success"))),
      newestRedditItemAt(),
    ]);

  const newest = (times: (string | null | undefined)[]): string | null =>
    times.filter((t): t is string => Boolean(t)).sort().at(-1) ?? null;

  const lastMarketSuccess = newest(marketSuccesses.map((r) => r?.finishedAt));
  const lastSocialSuccess = newest(socialSuccesses.map((r) => r?.finishedAt));
  const lastPulseSnapshot = newest(pulseMetas.map((m) => m?.snapshotAt));
  const newestPulseMeta =
    pulseMetas
      .filter((m): m is NonNullable<typeof m> => Boolean(m?.snapshotAt))
      .sort((a, b) => Date.parse(b.snapshotAt) - Date.parse(a.snapshotAt))[0] ?? null;

  const socialIngestion = describeSocialIngestion({
    latestRuns,
    lastRunsWithNewItems: syncRunsWithNewItems,
    snapshot: {
      provider: newestPulseMeta?.provider ?? null,
      isMock: newestPulseMeta?.isMock ?? null,
      snapshotAt: newestPulseMeta?.snapshotAt ?? null,
    },
    routing: socialIngestionRouting(),
    newestStoredItemAt: newestItemAt,
    staleAfterSecondsByJob: new Map(
      REDDIT_SYNC_JOBS.map((j) => [j, freshnessByJob.get(j)?.staleAfterSeconds ?? null]),
    ),
    now: new Date(),
  });

  return {
    service: {
      role: SERVICE_ROLE,
      readsFrom: "database",
      // The provider the worker's own run records name (see socialIngestion) —
      // not SOCIAL_DATA_PROVIDER, which no longer selects what is ingested.
      configuredSocialProvider: socialIngestion.provider ?? socialIngestion.routing.primary,
      configuredMarketProvider: env.MARKET_DATA_PROVIDER,
    },
    socialIngestion,
    worker: {
      // ok | degraded (stale or failing jobs) | down (silent) | unknown.
      status: health.status,
      silentForSeconds: health.silentForSeconds,
      staleJobs: health.staleJobs,
      failingJobs: health.failingJobs,
      // Scheduled jobs that never recorded a run (also listed as stale).
      missingJobs: health.missingJobs,
      // The worker is "seen" if any job ever reported in.
      lastRunAt: newest(latestRuns.map((r) => r.finishedAt)),
      lastMarketSuccessAt: lastMarketSuccess,
      lastSocialSuccessAt: lastSocialSuccess,
      jobs: latestRuns.map((r) => ({
        jobName: r.jobName,
        status: r.status,
        finishedAt: r.finishedAt,
        durationMs: r.durationMs,
        errorMessage: r.errorMessage,
        metadata: r.metadata,
        lastSuccessAt: freshnessByJob.get(r.jobName)?.lastSuccessAt ?? null,
        staleAfterSeconds: freshnessByJob.get(r.jobName)?.staleAfterSeconds ?? null,
        stale: freshnessByJob.get(r.jobName)?.stale ?? null,
      })).concat(
        health.missingJobs.map((jobName) => ({
          jobName,
          status: "never_ran",
          finishedAt: null,
          durationMs: null,
          errorMessage: null,
          metadata: null,
          lastSuccessAt: null,
          staleAfterSeconds: freshnessByJob.get(jobName)?.staleAfterSeconds ?? null,
          stale: true,
        })),
      ),
      recentErrors: recentErrors.map((r) => ({
        jobName: r.jobName,
        finishedAt: r.finishedAt,
        errorMessage: r.errorMessage,
      })),
    },
    snapshots: {
      lastPulseSnapshotAt: lastPulseSnapshot,
      pulseByTimeframe: PULSE_TIMEFRAMES.map((tf, i) => ({
        timeframe: tf,
        snapshotAt: pulseMetas[i]?.snapshotAt ?? null,
        provider: pulseMetas[i]?.provider ?? null,
        isMock: pulseMetas[i]?.isMock ?? null,
        warning: pulseMetas[i]?.warning ?? null,
      })),
    },
    // `ready` describes CONFIGURATION. Next to evidence that ingestion is failing
    // or has stored nothing for longer than the sync jobs' stale window, it read
    // as "serving live data" — the same contradiction /api/market-data/status
    // had (marketDataAvailability.ts). The configuration verdict is kept.
    social:
      social.status === "ready" && socialIngestion.warning && socialIngestion.consistent !== false
        ? {
            ...social,
            status: "degraded" as const,
            configurationStatus: "ready" as const,
            message: `${socialIngestion.warning} ${social.message ?? ""}`.trim(),
          }
        : social,
  };
}

/** Drop the API's read cache (aggregation cache over the DB). */
export function clearSocialCache(): void {
  memoryCache.clear();
}

/**
 * Re-warm the API read cache from the database. This does NOT fetch from a
 * provider — that is the worker's job (npm run social:refresh).
 */
export async function refreshSocialCache(): Promise<{
  cleared: boolean;
  warmed: Array<{
    timeframe: PulseTimeframe;
    provider: string;
    isMock: boolean;
    updatedAt: string;
  }>;
}> {
  clearSocialCache();
  const warmed: Array<{
    timeframe: PulseTimeframe;
    provider: string;
    isMock: boolean;
    updatedAt: string;
  }> = [];

  for (const timeframe of PULSE_TIMEFRAMES) {
    const r = await getSubredditPulse({ timeframe });
    warmed.push({
      timeframe,
      provider: r.provider,
      isMock: r.isMock,
      updatedAt: r.updatedAt,
    });
  }

  return { cleared: true, warmed };
}

export * from "./socialData.types.js";
export {
  TRACKED_SUBREDDITS,
  TRACKED_SUBREDDIT_NAMES,
  normalizeSubreddit,
  parseSubredditFilter,
} from "./subreddits.js";
