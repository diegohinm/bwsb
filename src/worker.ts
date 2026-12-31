// FIRST: refuse to start without DATABASE_URL / SUPABASE_* — before any import
// below reads them while loading.
import "./config/requireConnectionEnv.js";
// SECOND: console.* becomes structured JSON (lib/logger.ts) for everything below.
import "./lib/installLogging.js";

import { env } from "./config/env.js";
import { BRANDING } from "./config/branding.js";
import { describeBuildInfo } from "./lib/buildInfo.js";
import { arcticShiftWorkerConfig, redditConfig } from "./config/reddit.config.js";
import {
  describeRedditDataConfig,
  getRedditDataConfig,
} from "./config/redditDataConfig.js";
import { SERVICE_ROLE, isApiRole } from "./config/serviceRole.js";
import { WORKER_NAME } from "./config/ingestion.js";
import { WORKER_JOB_INTERVAL_SECONDS } from "./config/workerSchedule.js";
import { describePrismaPool } from "./config/databasePool.js";
import { isMainModule, pausedUnless, startJobLoop, type JobLoopHandle } from "./lib/jobRunner.js";
import {
  disconnectPrisma,
  prisma,
  prismaPool,
  registerPrismaShutdown,
  registerProcessSafetyNet,
} from "./lib/prisma.js";
import { withDbRetry } from "./lib/dbRetry.js";
import {
  onSchemaCompatible,
  prismaSchemaQuery,
  startSchemaGate,
  type SchemaGateState,
} from "./lib/schemaGate.js";
import { setTickerAllowlist } from "./services/social/tickerExtractor.service.js";
import { refreshMarketQuotes } from "./jobs/refreshMarketQuotes.job.js";
import { enqueueMarketDataWork } from "./jobs/enqueueMarketDataJobs.job.js";
import { runMarketDataQueue } from "./workers/market/databentoWorker.js";
import { acquirePredictionEvidence } from "./jobs/acquirePredictionEvidence.job.js";
import { refreshMarketMovers } from "./jobs/refreshMarketMovers.job.js";
import { refreshSocialPulse } from "./jobs/refreshSocialPulse.job.js";
import { describeRedditIngestion, syncRedditPosts } from "./jobs/syncRedditPosts.job.js";
import {
  CONFIG_REFRESH_MS,
  refreshRedditRuntimeConfig,
} from "./services/reddit/redditRuntimeConfig.js";
import { withCacheBump } from "./services/cache/cacheVersions.js";
import { dataRetention } from "./jobs/dataRetention.job.js";
import { syncRedditComments } from "./jobs/syncRedditComments.job.js";
import { refreshTickerStrip } from "./jobs/refreshTickerStrip.job.js";
import { refreshMarketPulse } from "./jobs/refreshMarketPulse.job.js";
import { refreshTickerSocialMetrics } from "./jobs/refreshTickerSocialMetrics.job.js";
import { refreshArenaTickerPerformance } from "./jobs/refreshArenaTickerPerformance.job.js";
import { recalculateArenaUserPerformance } from "./jobs/recalculateArenaUserPerformance.job.js";
import { refreshEarningsCalendar } from "./jobs/refreshEarningsCalendar.job.js";
import { refreshWsbPortfolio } from "./jobs/refreshWsbPortfolio.job.js";
import { refreshWsbBanbets } from "./jobs/refreshWsbBanbets.job.js";
import { syncWsbBanbets } from "./jobs/syncWsbBanbets.job.js";
import { resolveYoloBetsJob } from "./jobs/resolveYoloBets.job.js";
import { refreshTickerCatalog } from "./jobs/refreshTickerCatalog.job.js";
import { runRedditIngestion } from "./workers/redditWorker.js";
import { buildArcticShiftWorker } from "./workers/reddit/startArcticShiftWorker.js";
import type { ArcticShiftWorkerHandle } from "./workers/reddit/arcticShiftWorker.js";
import { describeRedditContentPolicy, getRedditContentPolicy } from "./config/redditContentPolicy.js";

/**
 * YOLOPulse INGESTION WORKER (bwsb-worker).
 *
 * The second of the two processes this repo deploys:
 *
 *   bwsb-api    (npm start)  Express. Reads DB snapshots. Calls no provider.
 *   bwsb-worker (npm run worker)  THIS. Calls Mindcase/Databento on a schedule,
 *                                 normalizes, aggregates, writes to Postgres.
 *
 * It exposes no HTTP surface: nothing here listens on a port. Provider API keys
 * belong to this service only.
 *
 * Reliability contract:
 *   - each job runs on its own interval (config/workerSchedule.ts) and is
 *     skipped (not queued) if the previous run is still in flight;
 *   - jobs marked `exclusive` (they call a paid or rate-limited provider, or
 *     advance a shared checkpoint) also hold a job_leases row while running, so
 *     the old and new instance of this service never run them twice during a
 *     deploy;
 *   - every execution writes a worker_runs row — success or failure;
 *   - a failing job is logged and retried on its next tick; it never takes the
 *     process down;
 *   - SIGTERM/SIGINT stop scheduling, wait briefly for in-flight work, then
 *     disconnect Prisma — all inside WORKER_SHUTDOWN_TIMEOUT_MS.
 */

/**
 * Shutdown budget. Render (and compose's stop_grace_period for jobs-worker)
 * allows 30s before SIGKILL: in-flight jobs get 15s to finish their writes,
 * the whole sequence 25s. A job still running at the deadline is abandoned —
 * its writes are idempotent and its lease expires on its own.
 */
const WORKER_DRAIN_MS = 15_000;
const WORKER_SHUTDOWN_TIMEOUT_MS = 25_000;

const loops: JobLoopHandle[] = [];
/** Holds the event loop open while every job timer is unref'd. */
let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
/** The paced Arctic Shift loop, when ARCTIC_SHIFT_ENABLED=true. */
let arcticShiftWorker: ArcticShiftWorkerHandle | undefined;
/** Periodic refresh of the Reddit runtime config (a call to the API). */
let runtimeConfigTimer: ReturnType<typeof setInterval> | undefined;

/**
 * Widen the provisional extractor's allowlist to the real catalog.
 *
 * Without this it only ever knew 24 hard-coded symbols, so anything else was
 * dropped from `SocialPostItem.tickers` before the in-memory aggregators saw it.
 *
 * AWAITED, NOT FIRE-AND-FORGET. The first version launched this as a floating
 * promise beside the schedulers, so a cold start ran the catalog read at the
 * same instant every job opened its first connection — the moment the pooler is
 * least able to serve one. Now it completes (or gives up) before any job is
 * scheduled, and it retries transient failures with backoff instead of losing
 * the allowlist for the lifetime of the process.
 *
 * It is NOT fatal. The authoritative associations are catalog-validated later,
 * against the database, so a worker that boots without the allowlist still
 * ingests correctly — it just falls back to the static symbol list for the
 * provisional in-memory value.
 */
async function primeTickerAllowlist(): Promise<void> {
  try {
    const rows = await withDbRetry(
      () => prisma.tickers.findMany({ where: { isActive: true }, select: { ticker: true } }),
      { label: "primeTickerAllowlist" },
    );
    setTickerAllowlist(rows.map((r) => r.ticker));
    console.log(`[worker] ticker allowlist primed with ${rows.length} symbols`);
  } catch (err) {
    console.error(
      "[worker] could not prime ticker allowlist — continuing with the static list:",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * One trivial query before anything is scheduled.
 *
 * Booting a dozen job loops against an unreachable database produces a dozen
 * near-simultaneous failures and a dozen retries; failing this once, slowly,
 * says the same thing far more cheaply. Not fatal either — the worker is
 * supposed to survive a database that comes back.
 */
async function checkDatabaseReachable(): Promise<boolean> {
  try {
    await withDbRetry(() => prisma.$queryRaw`SELECT 1`, { label: "worker boot health check" });
    console.log("[worker] database reachable");
    return true;
  } catch (err) {
    console.error(
      "[worker] database is NOT reachable at boot — schedulers will start anyway and retry:",
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

function banner(): void {
  console.log(
    `${BRANDING.productName} ingestion worker (${WORKER_NAME}) starting — role=${SERVICE_ROLE}, env=${env.NODE_ENV}`,
  );
  console.log(`[worker] Version: ${describeBuildInfo()}`);
  console.log(describePrismaPool(SERVICE_ROLE, prismaPool.effective));
  // THE COST-RELEVANT LINE. Printed once per boot so that, after any surprise on
  // the invoice, the log says exactly what this process believed it was allowed
  // to spend and on which communities. Seeing it TWICE in one startup means the
  // scheduler was registered twice and the bill is doubled.
  console.log(describeRedditIngestion());
  // Validated at boot in BOTH processes: the worker applies per-provider raw
  // retention from it, and a bad value must stop the process, not a job.
  console.log(describeRedditContentPolicy(getRedditContentPolicy()));

  console.log(
    // Pulse aggregation reads stored rows only; WHO collects them is the
    // [reddit-provider] routing line. SOCIAL_DATA_PROVIDER is not printed: it no
    // longer selects the ingestion source, and "social=mock" here contradicted
    // the arctic_shift rows the same process was storing.
    `[worker] social pulse aggregation (stored rows) every ${env.SOCIAL_DATA_REFRESH_SECONDS}s · ` +
      `market=${env.MARKET_DATA_PROVIDER} (mode=${env.MARKET_DATA_MODE}, delay ${env.MARKET_DATA_DELAY_MINUTES}m) every ${env.MARKET_DATA_REFRESH_SECONDS}s`,
  );

  // Reddit providers: report the configured mode, or why the job is off. A bad
  // configuration is logged here rather than thrown, so one invalid variable
  // cannot stop the market/social jobs from running.
  if (env.REDDIT_INGESTION_ENABLED) {
    try {
      console.log(
        `[worker] reddit=${describeRedditDataConfig(getRedditDataConfig())} every ${env.REDDIT_INGESTION_REFRESH_SECONDS}s`,
      );
    } catch (err) {
      console.error(
        `[worker] ⚠ ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (isApiRole) {
    // Not fatal: a misconfigured role should be loud, not silently useless.
    console.warn(
      "[worker] ⚠ SERVICE_ROLE=api on the worker process — provider calls are blocked by the role guard. " +
        "Set SERVICE_ROLE=worker on this service.",
    );
  }
  if (env.SOCIAL_DATA_PROVIDER === "mindcase" && !env.MINDCASE_API_KEY) {
    console.warn("[worker] ⚠ SOCIAL_DATA_PROVIDER=mindcase but MINDCASE_API_KEY is not set.");
  }
  if (env.MARKET_DATA_PROVIDER === "databento" && !env.DATABENTO_API_KEY) {
    console.warn("[worker] ⚠ MARKET_DATA_PROVIDER=databento but DATABENTO_API_KEY is not set.");
  }
}

/**
 * How often one community is revisited: cycle interval × number of communities.
 * Five subreddits on a five-minute cycle → each one every 25 minutes.
 */
function estimatedMinutesPerSubreddit(): number {
  return Math.round(
    (redditConfig.subreddits.length * redditConfig.pollIntervalMs) / 60_000,
  );
}

let schedulersStarted = false;

/**
 * Start every job loop. Idempotent.
 *
 * The guard is not theoretical: a module with a side effect at import time, or
 * an entrypoint loaded twice, would otherwise register a second full set of
 * intervals against the same connection pool — every job running twice as
 * often, each pair racing for the same three connections.
 */
export function startSchedulers(): void {
  if (schedulersStarted) {
    console.warn("[worker] schedulers already started — ignoring duplicate call");
    return;
  }
  schedulersStarted = true;
  // Handles from a previous run are stale once their timers are cleared.
  loops.length = 0;

  // Staggered first runs so a cold start does not hit both providers at once,
  // and so the strip job runs after the social/market data it depends on.
  // SCOPE BEFORE SCHEDULE. The worker has no community variable of its own; it
  // asks the backend which communities are active and refreshes that answer
  // every few minutes. A failure here does NOT stop the worker — the market and
  // analytics jobs are unaffected — it stops REDDIT INGESTION, because a worker
  // that cannot verify its scope must not spend money guessing at it.
  // Not awaited: the load is a network call to another service, and blocking
  // the whole scheduler on it would let a slow backend delay the market and
  // analytics jobs, which have nothing to do with Reddit scope. The Reddit jobs
  // are staggered behind it and refuse to run until it has succeeded, so the
  // ordering is enforced by the guard rather than by the await.
  void refreshRedditRuntimeConfig();
  runtimeConfigTimer = setInterval(() => void refreshRedditRuntimeConfig(), CONFIG_REFRESH_MS);
  runtimeConfigTimer.unref?.();

  loops.push(
    startJobLoop({
      name: "refreshMarketQuotes",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshMarketQuotes,
      exclusive: true,
      run: pausedUnless(
        env.MARKET_DATA_ACQUISITION_ENABLED,
        "MARKET_DATA_ACQUISITION_ENABLED",
        withCacheBump(refreshMarketQuotes, ["dashboard.ticker-strip", "dashboard.trending", "market.movers"]),
      ),
      initialDelayMs: 0,
    }),
    // THE MARKET-DATA PIPELINE, in two halves that never touch Reddit.
    //
    //   enqueueMarketDataJobs  reads ticker_activity + watchlists/positions and
    //                          writes job rows. No provider call.
    //   marketDataQueue        drains those rows, batches the symbols, and is
    //                          the only scheduled thing that reaches Databento
    //                          on demand.
    //
    // Deliberately split: the decision about WHAT is worth fetching is cheap,
    // database-only and safe to run often, while the FETCH is metered and
    // fails whenever the provider does. Neither one can stall the Reddit jobs
    // in this same process — a job loop that throws is logged and retried on
    // its next tick, never propagated.
    //
    // Neither needs a lease: enqueue de-duplicates its rows, and the queue
    // claims work with FOR UPDATE SKIP LOCKED, so two instances split the
    // queue instead of fetching the same symbols twice.
    startJobLoop({
      name: "enqueueMarketDataJobs",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.enqueueMarketDataJobs,
      run: pausedUnless(env.MARKET_DATA_ACQUISITION_ENABLED, "MARKET_DATA_ACQUISITION_ENABLED", enqueueMarketDataWork),
      // After the first quote refresh, so a cold start does not queue work for
      // symbols the legacy job is about to fetch anyway.
      initialDelayMs: 30_000,
    }),
    startJobLoop({
      name: "marketDataQueue",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.marketDataQueue,
      run: pausedUnless(env.MARKET_DATA_ACQUISITION_ENABLED, "MARKET_DATA_ACQUISITION_ENABLED", runMarketDataQueue),
      initialDelayMs: 45_000,
    }),
    // RESOLUTION EVIDENCE: the 1-minute bars active predictions settle from,
    // bought on schedule so resolution never waits for a chart view. Exclusive:
    // one instance buys per tick. Skipped (zero requests) unless
    // MARKET_PREDICTION_ACQUISITION_ENABLED; bounded by its instrument cap and
    // daily minute budget, and by the same market-hours gate as the quotes.
    startJobLoop({
      name: "acquirePredictionEvidence",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.acquirePredictionEvidence,
      exclusive: true,
      run: pausedUnless(env.MARKET_DATA_ACQUISITION_ENABLED, "MARKET_DATA_ACQUISITION_ENABLED", () => acquirePredictionEvidence()),
      initialDelayMs: 50_000,
    }),
    startJobLoop({
      name: "refreshMarketMovers",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshMarketMovers,
      exclusive: true,
      run: withCacheBump(refreshMarketMovers, ["market.movers"]),
      initialDelayMs: 5_000,
    }),
    // ── THE REDDIT INGESTION PAIR ────────────────────────────────────────────
    //
    // These two are the ONLY scheduled things that collect Reddit data, and the
    // only ones that COULD spend money on it. Which upstream they actually use
    // is not decided here and is not decided by them: each asks the source
    // router, which serves the free archive while it is healthy and reaches the
    // metered provider only after repeated failures or excessive archive lag.
    //
    // That indirection is the fix for a specific bug. These jobs used to
    // resolve their own provider from the social-data factory, so the free
    // archive could be configured as the Reddit source while every scheduled
    // run still went to the metered client — two settings, both readable as
    // authoritative, and the expensive one winning silently.
    //
    // Registered ONCE, here. A second registration would silently double the
    // request rate, which is why the startup banner prints the routing policy:
    // two identical lines in one boot is the symptom.
    startJobLoop({
      name: "syncRedditPosts",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.syncRedditPosts,
      exclusive: true,
      run: pausedUnless(env.REDDIT_ACQUISITION_ENABLED, "REDDIT_ACQUISITION_ENABLED", syncRedditPosts),
      initialDelayMs: 15_000,
    }),
    // TICKS EVERY MINUTE; SPENDS FAR LESS OFTEN. The cadence is not enforced by
    // this interval but by each thread's persisted `next_sync_at`: when the
    // market is closed a sync sets it ten minutes out, so the intervening ticks
    // find nothing due and make ZERO provider requests. Keeping the timer at one
    // minute means the market opening is picked up within a minute instead of
    // needing a second scheduler — and because the gate lives in the database
    // rather than in memory, a restart does not reset it.
    startJobLoop({
      name: "syncRedditComments",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.syncRedditComments,
      exclusive: true,
      run: pausedUnless(env.REDDIT_ACQUISITION_ENABLED, "REDDIT_ACQUISITION_ENABLED", syncRedditComments),
      initialDelayMs: 45_000,
    }),
    // Rolling retention, once a day, database only. DRY RUN unless
    // REDDIT_RETENTION_ENABLED / MARKET_RETENTION_ENABLED: it reports what it
    // would delete so the impact is reviewed before anything is removed.
    startJobLoop({
      name: "dataRetention",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.dataRetention,
      exclusive: true,
      run: dataRetention,
      initialDelayMs: 10 * 60_000,
    }),
    // Pulse aggregation is now a pure database job — see refreshSocialPulse.
    // It calls no provider, so its interval is a freshness choice, not a cost.
    startJobLoop({
      name: "refreshSocialPulse",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshSocialPulse,
      run: refreshSocialPulse,
      initialDelayMs: 10_000,
    }),
    startJobLoop({
      name: "refreshTickerStrip",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshTickerStrip,
      run: withCacheBump(refreshTickerStrip, ["dashboard.ticker-strip", "dashboard.trending"]),
      // Runs on DB data only — give the first social/market runs a head start.
      initialDelayMs: 60_000,
    }),
    // Dashboard Market Pulse: stance counts over stored Reddit ticker mentions.
    // Pure database derivation, so the gauge never costs an upstream request.
    startJobLoop({
      name: "refreshMarketPulse",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshMarketPulse,
      run: withCacheBump(refreshMarketPulse, ["dashboard.market-pulse"]),
      initialDelayMs: 65_000,
    }),
    // Per-ticker social buckets: pure derivation over stored content, so the
    // Popular Tickers sentiment column and the trend chart never touch a
    // provider. Runs after the social ingestion that feeds it.
    startJobLoop({
      name: "refreshTickerSocialMetrics",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshTickerSocialMetrics,
      run: refreshTickerSocialMetrics,
      initialDelayMs: 75_000,
    }),
    // Arena: both jobs derive from stored content and stored delayed quotes, so
    // the public page never costs an upstream request.
    startJobLoop({
      name: "refreshArenaTickerPerformance",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshArenaTickerPerformance,
      run: refreshArenaTickerPerformance,
      initialDelayMs: 100_000,
    }),
    startJobLoop({
      name: "recalculateArenaUserPerformance",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.recalculateArenaUserPerformance,
      run: recalculateArenaUserPerformance,
      initialDelayMs: 130_000,
    }),
    // Earnings calendar: the ONE job here that calls an external provider on a
    // slow cadence. Six hours by default — report dates move on the scale of
    // days, so polling faster would spend provider budget for nothing.
    startJobLoop({
      name: "refreshEarningsCalendar",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshEarningsCalendar,
      run: refreshEarningsCalendar,
      // Last in the cold-start order: it picks its symbols from the social
      // aggregates the jobs above have just written.
      initialDelayMs: 150_000,
    }),
    // The two WSB jobs derive from stored content and stored quotes — no
    // provider call, so their interval is a CPU/DB choice, not a rate-limit one.
    // They run last in the cold-start order because they consume what the
    // social and market jobs above have just written.
    startJobLoop({
      name: "refreshWsbPortfolio",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshWsbPortfolio,
      run: refreshWsbPortfolio,
      initialDelayMs: 90_000,
    }),
    startJobLoop({
      name: "refreshWsbBanbets",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshWsbBanbets,
      run: refreshWsbBanbets,
      initialDelayMs: 120_000,
    }),
    // Settles the Arena: YOLOPulse bets against stored candles, then any
    // confirmed banbet that resolved without a score. Offset behind the banbet
    // refresh so it scores what that run just settled.
    // THE OFFICIAL BANBET PIPELINE, on its own minute-scale cadence.
    //
    // Faster than the quarter-hour WSB jobs because the bot's verdicts are what
    // the leaderboard is made of and a result arriving is worth picking up
    // promptly. It costs one request to a FREE archive per tick, so the
    // interval is a freshness choice rather than a budget one.
    startJobLoop({
      name: "syncWsbBanbets",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.syncWsbBanbets,
      exclusive: true,
      run: pausedUnless(env.REDDIT_ACQUISITION_ENABLED, "REDDIT_ACQUISITION_ENABLED", syncWsbBanbets),
      initialDelayMs: 135_000,
    }),
    startJobLoop({
      name: "resolveYoloBets",
      intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.resolveYoloBets,
      run: pausedUnless(env.TOURNAMENT_SETTLEMENT_ENABLED, "TOURNAMENT_SETTLEMENT_ENABLED", resolveYoloBetsJob),
      initialDelayMs: 150_000,
    }),
  );

  // Ticker catalog: one public text file a day. Scheduled through the same
  // loop as everything else, so it inherits the overlap guard — a slow refresh
  // is skipped rather than started twice — and writes a worker_runs row.
  if (env.TICKER_CATALOG_ENABLED) {
    loops.push(
      startJobLoop({
        name: "refreshTickerCatalog",
        intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.refreshTickerCatalog,
        run: refreshTickerCatalog,
        // Last of the staggered starts: the catalog changes daily, so nothing
        // is lost by letting the market and social jobs claim the pool first.
        initialDelayMs: 30_000,
      }),
    );
  } else {
    console.log(
      "[worker] ticker catalog refresh is disabled (set TICKER_CATALOG_ENABLED=true to schedule it).",
    );
  }

  // The paced Arctic Shift loop — SUPERSEDED, and off by default.
  //
  // It predates the source router and solves the same problem a different way:
  // a round-robin across every TRACKED subreddit at one request per five
  // minutes, writing posts only, into `reddit_posts` — a table no product
  // surface reads. It never wrote comments at all.
  //
  // It is now redundant AND actively harmful if left on: the sync jobs above
  // already collect the active community from the same archive, incrementally
  // and into the tables the product actually reads, so running both means two
  // independent things fetching the same subreddit on different schedules —
  // the double ingestion this migration exists to remove.
  //
  // Kept behind its flag rather than deleted because it is still the only way
  // to run a paced multi-subreddit backfill, which is a real (manual) need.
  if (arcticShiftWorkerConfig.enabled && !env.REDDIT_ACQUISITION_ENABLED) {
    console.log("[worker] arctic_shift paced loop not started: REDDIT_ACQUISITION_ENABLED=false.");
  } else if (arcticShiftWorkerConfig.enabled) {
    console.warn(
      "[worker] ⚠ ARCTIC_SHIFT_ENABLED=true starts the LEGACY paced loop IN ADDITION to the " +
        "scheduled Reddit sync jobs. Both fetch the same community from the same archive. " +
        "Set ARCTIC_SHIFT_ENABLED=false unless you are deliberately running a backfill.",
    );
    arcticShiftWorker = buildArcticShiftWorker();
    console.log(
      `[worker] arctic_shift paced loop: 1 request / ${redditConfig.pollIntervalMs / 1000}s across ` +
        `${redditConfig.subreddits.length} subreddit(s) — ` +
        `~${estimatedMinutesPerSubreddit()} min per subreddit`,
    );
    // Fire-and-forget: the loop awaits its own pacing and stops on shutdown.
    // The catch is required, not stylistic — this promise lives for the whole
    // process, so without one a single rejection deep in the paced loop becomes
    // an unhandled rejection with no indication of where it came from.
    arcticShiftWorker.start().catch((err: unknown) =>
      console.error(
        "[worker] arcticShift loop stopped with an error:",
        err instanceof Error ? err.message : err,
      ),
    );

    if (env.REDDIT_INGESTION_ENABLED) {
      console.warn(
        "[worker] ⚠ REDDIT_INGESTION_ENABLED=true is IGNORED while ARCTIC_SHIFT_ENABLED=true: " +
          "the legacy provider-layer ingestion and the paced loop would both fetch the same " +
          "subreddits, and neither writes the tables the product reads.",
      );
    }
  } else if (env.REDDIT_INGESTION_ENABLED) {
    loops.push(
      startJobLoop({
        name: "runRedditIngestion",
        intervalSeconds: WORKER_JOB_INTERVAL_SECONDS.runRedditIngestion,
        exclusive: true,
        run: pausedUnless(env.REDDIT_ACQUISITION_ENABLED, "REDDIT_ACQUISITION_ENABLED", runRedditIngestion),
        // Last of the staggered starts: it is the heaviest provider job.
        initialDelayMs: 20_000,
      }),
    );
  } else {
    console.log(
      "[worker] Reddit ingestion is disabled (set REDDIT_INGESTION_ENABLED=true to schedule it).",
    );
  }

  // Keep the process alive even when every timer is unref'd.
  keepAliveTimer = setInterval(() => {}, 1 << 30);
}

/**
 * Stop scheduling. Idempotent, and safe to call before `startSchedulers`.
 *
 * Only stops the CLOCK. Work already in flight keeps its connection and is
 * given a grace period by the caller — killing it here would abandon a
 * half-written snapshot.
 */
export function stopSchedulers(): void {
  for (const loop of loops) loop.stop();
  // The handles are DELIBERATELY kept. `activeJobNames()` reads them to decide
  // how long to wait for in-flight work, so emptying the array here would make
  // the grace period believe nothing was running and disconnect the pool out
  // from under a job mid-write.
  arcticShiftWorker?.stop();
  if (runtimeConfigTimer) {
    clearInterval(runtimeConfigTimer);
    runtimeConfigTimer = undefined;
  }
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = undefined;
  }
  schedulersStarted = false;
}

/** True while any scheduled job is mid-execution. */
function activeJobNames(): string[] {
  const names = loops.filter((l) => l.isRunning()).map((l) => l.name);
  if (arcticShiftWorker?.isRunning()) names.push("arcticShiftCycle");
  return names;
}

/**
 * What the worker does with the schema gate's first verdict.
 *
 *   compatible    start the schedulers
 *   unreachable   start them once a retry verifies the schema (the gate keeps
 *                 checking; a database that comes back is the normal case)
 *   incompatible  start NOTHING and exit non-zero. No job loop, no retention,
 *                 no provider request, no queued job: every one of them would
 *                 fail against tables this database does not have (the
 *                 2026-12-30 incident). Exiting is what makes the platform see
 *                 it: the deploy fails and the previous instance keeps running.
 *
 * Exported for tests. `exit` is called once, with the exit code.
 */
export function actOnSchemaVerdict(
  first: SchemaGateState,
  deps: { start: () => void; exit: (code: number) => void; whenCompatible?: (fn: () => void) => void },
): "started" | "waiting" | "refused" {
  if (first.status === "compatible") {
    deps.start();
    return "started";
  }
  if (first.status === "incompatible") {
    console.error(
      "[worker] REFUSING TO START: the database schema is older than this build. No job was scheduled. " +
        "Apply the pending migrations (docs/DATA_INFRASTRUCTURE.md §7), then deploy again.",
    );
    deps.exit(1);
    return "refused";
  }
  console.warn("[worker] database schema not verified yet — schedulers start once it is");
  (deps.whenCompatible ?? onSchemaCompatible)(() => {
    console.log("[worker] database schema verified — starting schedulers");
    deps.start();
  });
  return "waiting";
}

async function main(): Promise<void> {
  banner();

  // Boot order: configuration, then connectivity, then caches, then signal
  // handlers, and only then the schedulers. Registering the handlers before the
  // loops means a SIGTERM arriving mid-boot is still handled.
  await checkDatabaseReachable();
  await primeTickerAllowlist();

  registerProcessSafetyNet("worker");

  // Stop scheduling, let in-flight jobs finish their writes, then disconnect
  // Prisma (registerPrismaShutdown runs this callback first, so the grace period
  // below still has a live connection pool).
  registerPrismaShutdown(
    "worker",
    async (signal) => {
      console.log(`[worker] ${signal} received — stopping schedulers…`);
      stopSchedulers();

      // Give in-flight jobs a bounded grace period to finish their DB writes.
      const deadline = Date.now() + WORKER_DRAIN_MS;
      while (activeJobNames().length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
      const stillRunning = activeJobNames();
      if (stillRunning.length > 0) {
        console.warn(`[worker] still running at shutdown: ${stillRunning.join(", ")}`);
      }
    },
    { timeoutMs: WORKER_SHUTDOWN_TIMEOUT_MS },
  );

  // SCHEMA GATE before any scheduler (lib/schemaGate.ts). Read-only, never migrates.
  const first = await startSchemaGate({
    db: prismaSchemaQuery(prisma),
    requireHistory: env.NODE_ENV === "production",
    label: "worker",
  });
  const outcome = actOnSchemaVerdict(first, {
    start: () => {
      startSchedulers();
      console.log("[worker] ready.");
    },
    exit: (code) => {
      process.exitCode = code;
      // Release the pool, then leave: nothing else is running.
      void disconnectPrisma().finally(() => process.exit(code));
    },
  });
  if (outcome === "refused") return;
}

// GUARDED, so importing this module in a test does not boot a second worker —
// the exact class of import side effect that lets two sets of schedulers run
// against one connection pool.
if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error("[worker] fatal error during startup:", err);
    process.exitCode = 1;
  });
}
