import { env } from "./env.js";
import { arcticShiftWorkerConfig } from "./reddit.config.js";

/**
 * Every scheduled worker job and how often it runs, in seconds.
 *
 * ONE TABLE, TWO READERS: src/worker.ts schedules from it, and the API's
 * /api/ingestion/status judges freshness against it — so "how often should this
 * have run" cannot drift from "how often it is scheduled". The API reads it with
 * its OWN environment; a cadence variable set only on the worker service falls
 * back to the same code default here, and the 15-minute floor in
 * jobStaleAfterSeconds absorbs the difference for every short-interval job.
 */
export const WORKER_JOB_INTERVAL_SECONDS = {
  refreshMarketQuotes: env.MARKET_DATA_REFRESH_SECONDS,
  enqueueMarketDataJobs: env.MARKET_DATA_REFRESH_SECONDS,
  marketDataQueue: env.MARKET_QUEUE_POLL_SECONDS,
  // Resolution evidence for active predictions; a no-op unless
  // MARKET_PREDICTION_ACQUISITION_ENABLED (same cadence as the quote refresh).
  acquirePredictionEvidence: env.MARKET_DATA_REFRESH_SECONDS,
  refreshMarketMovers: env.MARKET_MOVERS_REFRESH_SECONDS,
  syncRedditPosts: env.REDDIT_POSTS_INTERVAL_MINUTES * 60,
  // Ticks every minute; the spend cadence is each thread's persisted next_sync_at.
  syncRedditComments: 60,
  refreshSocialPulse: env.SOCIAL_DATA_REFRESH_SECONDS,
  refreshTickerStrip: env.TICKER_STRIP_REFRESH_SECONDS,
  refreshMarketPulse: env.MARKET_PULSE_REFRESH_SECONDS,
  refreshTickerSocialMetrics: env.TICKER_STRIP_REFRESH_SECONDS,
  refreshArenaTickerPerformance: env.ARENA_REFRESH_SECONDS,
  recalculateArenaUserPerformance: env.ARENA_REFRESH_SECONDS,
  refreshEarningsCalendar: env.EARNINGS_REFRESH_SECONDS,
  refreshWsbPortfolio: env.WSB_REFRESH_SECONDS,
  refreshWsbBanbets: env.WSB_REFRESH_SECONDS,
  syncWsbBanbets: env.WSB_BANBET_REFRESH_SECONDS,
  resolveYoloBets: env.WSB_REFRESH_SECONDS,
  refreshTickerCatalog: Math.round(env.TICKER_CATALOG_REFRESH_INTERVAL_MS / 1000),
  runRedditIngestion: env.REDDIT_INGESTION_REFRESH_SECONDS,
  // Daily rolling retention; a dry run unless explicitly enabled.
  dataRetention: env.DATA_RETENTION_INTERVAL_HOURS * 3_600,
} satisfies Record<string, number>;

export type WorkerJobName = keyof typeof WORKER_JOB_INTERVAL_SECONDS;

/**
 * Is this job scheduled at all under the current configuration? Mirrors the
 * two conditional registrations in src/worker.ts, so a deliberately disabled
 * job is never reported as stale.
 */
export function isWorkerJobScheduled(name: WorkerJobName): boolean {
  switch (name) {
    case "refreshTickerCatalog":
      return env.TICKER_CATALOG_ENABLED;
    case "runRedditIngestion":
      return env.REDDIT_INGESTION_ENABLED && !arcticShiftWorkerConfig.enabled;
    default:
      return true;
  }
}

/** Every job the worker schedules under the current configuration. */
export function scheduledWorkerJobs(): WorkerJobName[] {
  return (Object.keys(WORKER_JOB_INTERVAL_SECONDS) as WorkerJobName[]).filter(isWorkerJobScheduled);
}

/**
 * How long after its last healthy run a job's output counts as stale: three
 * missed runs, never under fifteen minutes — the rule the ticker strip and
 * Market Pulse snapshots already use. One late run is jitter; three is a worker
 * that has stopped publishing.
 */
export function jobStaleAfterSeconds(intervalSeconds: number): number {
  return Math.max(3 * intervalSeconds, 15 * 60);
}
