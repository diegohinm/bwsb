import { prisma } from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { latestRegularSessionOpen } from "../market/usMarketCalendar.js";
import { sharedResult } from "../../lib/sharedResult.js";
import { WORKER_JOB_INTERVAL_SECONDS, jobStaleAfterSeconds } from "../../config/workerSchedule.js";
import { HEALTHY_RUN_STATUSES } from "../../repositories/workerRuns.repository.js";
import { getMarketProviderStatus } from "./marketData.service.js";
import type { MarketDataProviderStatus } from "./marketData.types.js";

/**
 * GET /api/market-data/status — CONFIGURATION and INGESTION, told apart.
 *
 * `getMarketProviderStatus()` answers "is a provider configured" — for
 * Databento, "an API key is present". It never touches the network (the API
 * process must not call Databento) and so cannot know whether the key WORKS.
 * Served alone, it read `status: "ready"` while every quote refresh in the
 * worker failed authentication (2026-12-20: `auth_invalid_username_in_basic_auth`
 * on every run, no successful quote run since 2026-12-02), and the dashboard
 * quote cards had nothing real to show.
 *
 * The API cannot test the key either, but it can read what the worker that
 * holds it recorded: the quote job's runs in `worker_runs` and the newest real
 * stored quote. This module adds that evidence and derives the public status
 * from it:
 *
 *   configurationStatus   what the provider adapter reports (unchanged)
 *   ingestion.status      ok · failing (latest run errored) · stale (no healthy
 *                         run within the job's stale window) · never (no run)
 *   status                the configuration status, except "ready" becomes
 *                         "degraded" when ingestion is not ok
 *
 * The raw worker error is NOT exposed here (public route); only its kind. The
 * operator endpoint /api/ingestion/status keeps the full message.
 */

export const QUOTE_JOB = "refreshMarketQuotes";

export type QuoteIngestionStatus = "ok" | "failing" | "stale" | "outdated" | "never";
export type QuoteErrorKind = "auth" | "rate_limit" | "network" | "provider";
/**
 * Why an `outdated` feed is outdated.
 *   provider_not_published  the provider's own data ends before the latest
 *                           regular session opened — nothing to fetch yet
 *   not_stored              the provider has that session, our store does not
 *   unknown                 the provider's availability end was not recorded
 */
export type QuoteOutdatedReason = "provider_not_published" | "not_stored" | "unknown";

/**
 * Has the provider published any of the regular session a current quote would
 * come from (the latest one opened by `now − delay`)? Null when either side is
 * unknown. Pure — exported for tests and for the quote job's run metadata.
 */
export function providerPublishedLatestSession(
  availableUntil: string | null | undefined,
  now: Date,
): boolean | null {
  const end = Date.parse(availableUntil ?? "");
  if (!Number.isFinite(end)) return null;
  const session = latestRegularSessionOpen(new Date(now.getTime() - env.MARKET_DATA_DELAY_MINUTES * 60_000));
  return session ? end > session.getTime() : null;
}

export interface QuoteIngestion {
  job: typeof QUOTE_JOB;
  status: QuoteIngestionStatus;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  /** Newest healthy run within the lookback, or null. */
  lastSuccessAt: string | null;
  /** Kind of the latest run's error, when the latest run errored. */
  lastErrorKind: QuoteErrorKind | null;
  /** Newest bar time among real (non-mock) stored quotes. */
  latestQuoteAt: string | null;
  /** Exclusive historical dataset boundary reported by the last successful refresh. */
  providerDataAvailableUntil?: string;
  /** Present only when `status` is "outdated". */
  outdatedReason?: QuoteOutdatedReason;
  /** Open of the regular session a current quote would belong to. Present with `outdatedReason`. */
  latestSessionOpen?: string;
  /** Real (non-mock) symbols with a stored quote. */
  storedSymbols: number;
  staleAfterSeconds: number;
}

export type MarketDataStatusWithIngestion = Omit<MarketDataProviderStatus, "status"> & {
  status: MarketDataProviderStatus["status"] | "degraded";
  configurationStatus: MarketDataProviderStatus["status"];
  ingestion: QuoteIngestion;
};

/** Classify a (already masked) worker error message. Pure — exported for tests. */
export function quoteErrorKind(message: string | null | undefined): QuoteErrorKind | null {
  if (!message) return null;
  if (/auth|unauthori[sz]ed|forbidden|invalid username|api[ _-]?key|\b401\b|\b403\b/i.test(message)) return "auth";
  if (/\b429\b|rate.?limit|too many requests/i.test(message)) return "rate_limit";
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timed? ?out|network|fetch failed/i.test(message)) {
    return "network";
  }
  return "provider";
}

export interface QuoteIngestionInput {
  providerDataAvailableUntil?: unknown;
  latestRun: { status: string; finishedAt: string | null; errorMessage: string | null } | null;
  lastSuccessAt: string | null;
  latestQuoteAt: string | null;
  storedSymbols: number;
  now: Date;
  staleAfterSeconds: number;
}

/** Pure — exported for tests. */
export function assessQuoteIngestion(input: QuoteIngestionInput): QuoteIngestion {
  const { latestRun, lastSuccessAt, now, staleAfterSeconds } = input;
  const end = typeof input.providerDataAvailableUntil === "string"
    ? Date.parse(input.providerDataAvailableUntil) : NaN;
  const base = {
    job: QUOTE_JOB,
    lastRunAt: latestRun?.finishedAt ?? null,
    lastRunStatus: latestRun?.status ?? null,
    lastSuccessAt,
    latestQuoteAt: input.latestQuoteAt,
    ...(Number.isFinite(end) ? { providerDataAvailableUntil: new Date(end).toISOString() } : {}),
    storedSymbols: input.storedSymbols,
    staleAfterSeconds,
  } as const;

  if (!latestRun) return { ...base, status: "never", lastErrorKind: null };
  if (latestRun.status === "error") {
    return { ...base, status: "failing", lastErrorKind: quoteErrorKind(latestRun.errorMessage) };
  }
  const age = lastSuccessAt ? (now.getTime() - Date.parse(lastSuccessAt)) / 1000 : Infinity;
  if (!Number.isFinite(age) || age < 0 || age > staleAfterSeconds)
    return { ...base, status: "stale", lastErrorKind: null };
  // An authenticated historical request can repeatedly return yesterday's bars.
  // Use the same session boundary as the tape, including weekends and holidays.
  const session = latestRegularSessionOpen(new Date(now.getTime() - env.MARKET_DATA_DELAY_MINUTES * 60_000));
  const observed = Date.parse(input.latestQuoteAt ?? "");
  const usable = input.storedSymbols > 0 && Number.isFinite(observed) && observed <= now.getTime()
    && (!session || observed >= session.getTime());
  if (usable) return { ...base, status: "ok", lastErrorKind: null };
  // A healthy run that keeps storing yesterday's bars is either the provider
  // not having published today's session yet, or our ingestion missing it.
  // Only the first is "nothing to fix here"; say which one it is.
  const published = providerPublishedLatestSession(base.providerDataAvailableUntil, now);
  return {
    ...base,
    status: "outdated",
    lastErrorKind: null,
    outdatedReason: published === false ? "provider_not_published" : published ? "not_stored" : "unknown",
    ...(session ? { latestSessionOpen: session.toISOString() } : {}),
  };
}

const KIND_TEXT: Record<QuoteErrorKind, string> = {
  auth: "the provider rejected the worker's credentials",
  rate_limit: "the provider is rate-limiting the worker",
  network: "the worker cannot reach the provider",
  provider: "the provider returned an error",
};

/** Pure — exported for tests. */
export function withIngestion(
  config: MarketDataProviderStatus,
  ingestion: QuoteIngestion,
): MarketDataStatusWithIngestion {
  const degraded = config.status === "ready" && ingestion.status !== "ok";
  const since = ingestion.latestQuoteAt ? ` Newest stored quote: ${ingestion.latestQuoteAt}.` : " No real quote is stored.";
  const message = !degraded
    ? config.message
    : ingestion.status === "failing"
      ? `Provider configured, but quote ingestion is failing: ${KIND_TEXT[ingestion.lastErrorKind ?? "provider"]}.` + since
      : ingestion.status === "outdated" && ingestion.outdatedReason === "provider_not_published"
        ? `Quote refresh succeeded, but the provider has published data only through ${ingestion.providerDataAvailableUntil}; ` +
          `the regular session that opened ${ingestion.latestSessionOpen ?? "most recently"} is not available from it yet.` + since
      : ingestion.status === "outdated"
        ? "Quote refresh succeeded, but no usable quote is stored for the latest regular session." + since
      : ingestion.status === "never"
        ? "Provider configured, but the quote worker has never run." + since
        : `Provider configured, but no quote refresh has succeeded since ${ingestion.lastSuccessAt ?? "the lookback window began"}.` + since;

  return {
    ...config,
    configurationStatus: config.status,
    status: degraded ? "degraded" : config.status,
    ...(message !== undefined ? { message } : {}),
    ingestion,
  };
}

const LOOKBACK_DAYS = 7;

async function readQuoteIngestion(now: Date): Promise<QuoteIngestion> {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
  const [latestRun, lastSuccess, stored] = await Promise.all([
    prisma.workerRuns.findFirst({
      where: { jobName: QUOTE_JOB, status: { not: "skipped" } },
      orderBy: { createdAt: "desc" },
      select: { status: true, finishedAt: true, errorMessage: true },
    }),
    prisma.workerRuns.findFirst({
      where: { jobName: QUOTE_JOB, status: { in: HEALTHY_RUN_STATUSES }, createdAt: { gte: since } },
      orderBy: { createdAt: "desc" },
      select: { finishedAt: true, metadata: true },
    }),
    prisma.marketQuotesLatest.aggregate({
      where: { isMock: false, provider: { not: "mock" }, price: { not: null } },
      _max: { observedAt: true },
      _count: { _all: true },
    }),
  ]);

  return assessQuoteIngestion({
    latestRun: latestRun
      ? {
          status: latestRun.status,
          finishedAt: latestRun.finishedAt?.toISOString() ?? null,
          errorMessage: latestRun.errorMessage,
        }
      : null,
    lastSuccessAt: lastSuccess?.finishedAt?.toISOString() ?? null,
    providerDataAvailableUntil: lastSuccess?.metadata && typeof lastSuccess.metadata === "object"
      && !Array.isArray(lastSuccess.metadata) ? lastSuccess.metadata.providerDataAvailableUntil : undefined,
    latestQuoteAt: stored._max.observedAt?.toISOString() ?? null,
    storedSymbols: stored._count._all,
    now,
    staleAfterSeconds: jobStaleAfterSeconds(WORKER_JOB_INTERVAL_SECONDS[QUOTE_JOB]),
  });
}

/** Public, cached briefly: three reads, shared by concurrent callers. */
const cachedIngestion = sharedResult(() => readQuoteIngestion(new Date()), 10_000);

export async function getMarketDataStatusWithIngestion(): Promise<MarketDataStatusWithIngestion> {
  const [config, ingestion] = await Promise.all([getMarketProviderStatus(), cachedIngestion()]);
  return withIngestion(config, ingestion);
}
