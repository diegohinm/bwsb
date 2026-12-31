import { env } from "../config/env.js";
import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
// The provider BEFORE marketCoverage: marketCoverage → candleCache → provider →
// marketCoverage is a cycle, and entering it at marketCoverage leaves
// prismaCoverageStore uninitialized when the provider module evaluates (TDZ).
import {
  DatabentoMarketDataProvider,
  databentoCandleCoverageKey,
} from "../services/market-data/providers/databentoMarketData.provider.js";
import { prismaCoverageStore, type Span } from "../services/market-data/marketCoverage.js";
import { getMarketDataProvider } from "../services/market-data/marketDataProvider.factory.js";
import {
  batchRequests,
  knownSymbols,
  loadActivePredictions,
  minutesRequestedToday,
  planAcquisition,
  requirementsFor,
  type ActivePrediction,
} from "../services/market-data/predictionEvidence.service.js";
import { marketSyncGate, type MarketSyncGate } from "../services/market/marketSyncGate.js";
import { RESOLUTION_INTERVAL } from "../services/arena/betResolution.service.js";

/**
 * WORKER JOB — buy the 1-minute bars active predictions will be settled from.
 *
 * Before this job those bars were bought only when somebody opened the
 * ticker's chart, so whether a bet could be resolved depended on page visits.
 * This runs on the worker's schedule whether or not anyone visits YOLOPulse.
 *
 * ONE JOB FOR EVERY PREDICTION TYPE, on the existing market pipeline: it reads
 * the bets (predictionEvidence.service), subtracts market_data_coverage, and
 * buys through the provider's coverage-based acquisition — the same lock, the
 * same coverage rows and the same candle table as the quote and chart paths.
 * It adds no process and no queue.
 *
 * SPENDING IS BOUNDED FOUR WAYS, and every bound fails toward buying less:
 *   - MARKET_PREDICTION_ACQUISITION_ENABLED (off by default);
 *   - MARKET_PREDICTION_MAX_INSTRUMENTS per run;
 *   - MARKET_PREDICTION_DAILY_MINUTE_BUDGET symbol-minutes per UTC day,
 *     counted from this job's own worker_runs rows (survives restarts);
 *   - the market sync gate: no request outside the regular session and its
 *     closing sync, and never past the display cutoff or the publication edge.
 * Regular-session minutes only: the resolver never reads extended hours.
 * A bet left uncovered by any of these stays PENDING_VERIFICATION — the
 * resolver never marks a bet lost because a bar was not bought.
 */

export const JOB_NAME = "acquirePredictionEvidence";

export type EvidenceDeps = {
  now: () => Date;
  enabled: boolean;
  providerName: string;
  maxInstruments: number;
  dailyBudget: number;
  delayMinutes: number;
  gate: () => Promise<Pick<MarketSyncGate, "allowed" | "reason" | "kind">>;
  loadPredictions: () => Promise<ActivePrediction[]>;
  known: (tickers: readonly string[]) => Promise<Set<string>>;
  covered: (symbols: readonly string[], span: Span) => Promise<Map<string, Span[]>>;
  usedToday: (now: Date) => Promise<number>;
  acquire: (
    requests: ReadonlyArray<{ span: Span; symbols: readonly string[] }>,
  ) => Promise<{ requests: number; records: number; alreadyCovered: number }>;
};

export function defaultEvidenceDeps(): EvidenceDeps {
  const key = databentoCandleCoverageKey(RESOLUTION_INTERVAL);
  return {
    now: () => new Date(),
    enabled: env.MARKET_PREDICTION_ACQUISITION_ENABLED,
    providerName: env.MARKET_DATA_PROVIDER,
    maxInstruments: env.MARKET_PREDICTION_MAX_INSTRUMENTS,
    dailyBudget: env.MARKET_PREDICTION_DAILY_MINUTE_BUDGET,
    delayMinutes: env.MARKET_DATA_DELAY_MINUTES,
    gate: () => marketSyncGate({ scope: "scheduled" }),
    loadPredictions: loadActivePredictions,
    known: knownSymbols,
    covered: (symbols, span) => prismaCoverageStore.coveredSpans(key, symbols, span),
    usedToday: (now) => minutesRequestedToday(JOB_NAME, now),
    acquire: async (requests) => {
      const provider = getMarketDataProvider();
      if (!(provider instanceof DatabentoMarketDataProvider)) {
        throw new Error(`resolution evidence needs the Databento provider, not ${provider.name}`);
      }
      return provider.acquireMinuteSpans(requests);
    },
  };
}

export async function acquirePredictionEvidence(deps: EvidenceDeps = defaultEvidenceDeps()): Promise<JobMetadata> {
  if (!deps.enabled) {
    return { status: "skipped", reason: "MARKET_PREDICTION_ACQUISITION_ENABLED=false", providerRequests: 0 };
  }
  if (deps.providerName !== "databento") {
    return { status: "skipped", reason: `MARKET_DATA_PROVIDER=${deps.providerName}`, providerRequests: 0 };
  }

  const now = deps.now();
  const predictions = await deps.loadPredictions();
  if (predictions.length === 0) {
    return { status: "success_without_change", activePredictions: 0, instruments: 0, providerRequests: 0 };
  }

  const cutoffMs = now.getTime() - deps.delayMinutes * 60_000;
  const requirements = requirementsFor(predictions, cutoffMs);
  const withSpans = requirements.filter((r) => r.spans.length > 0);
  const hull: Span | null = withSpans.length
    ? {
        start: Math.min(...withSpans.flatMap((r) => r.spans.map((s) => s.start))),
        end: Math.max(...withSpans.flatMap((r) => r.spans.map((s) => s.end))),
      }
    : null;
  const tickers = requirements.map((r) => r.ticker);
  const [known, covered, usedToday] = await Promise.all([
    deps.known(tickers),
    hull ? deps.covered(tickers, hull) : Promise.resolve(new Map<string, Span[]>()),
    deps.usedToday(now),
  ]);
  const budgetRemaining = Math.max(0, deps.dailyBudget - usedToday);
  const plan = planAcquisition({
    requirements,
    covered,
    known,
    maxInstruments: deps.maxInstruments,
    budgetRemaining,
  });

  const base = {
    activePredictions: predictions.length,
    instruments: requirements.length,
    alreadyCovered: plan.alreadyCovered.length,
    nothingPublishedYet: plan.nothingYet.length,
    invalidInstruments: plan.invalid,
    deferredByCap: plan.deferredByCap,
    deferredByBudget: plan.deferredByBudget,
    dailyBudget: deps.dailyBudget,
    usedToday,
  };

  if (plan.selected.length === 0) {
    return { status: "success_without_change", ...base, symbolMinutesRequested: 0, providerRequests: 0 };
  }

  // Market hours, the closing sync and the display delay decide WHEN; the plan
  // decided WHAT. Outside the gate nothing is requested and nothing is spent.
  const gate = await deps.gate();
  if (!gate.allowed) {
    return {
      status: "skipped_market_closed",
      reason: gate.reason,
      ...base,
      wouldRequestMinutes: plan.plannedMinutes,
      symbolMinutesRequested: 0,
      providerRequests: 0,
    };
  }

  const requests = batchRequests(plan.selected);
  const acquired = await deps.acquire(requests);
  console.log(
    `[worker] ${JOB_NAME}: predictions=${predictions.length} instruments=${requirements.length} ` +
      `selected=${plan.selected.length} spans=${requests.length} providerRequests=${acquired.requests} ` +
      `minutes=${plan.plannedMinutes} deferredByCap=${plan.deferredByCap.length} ` +
      `deferredByBudget=${plan.deferredByBudget.length} budgetLeft=${budgetRemaining - plan.plannedMinutes}`,
  );
  return {
    ...base,
    syncKind: gate.kind,
    selected: plan.selected.map((s) => s.ticker),
    spans: requests.length,
    // What the budget counts: the planned symbol-minutes, an upper bound on
    // what was bought (the provider path subtracts coverage again under its lock).
    symbolMinutesRequested: plan.plannedMinutes,
    providerRequests: acquired.requests,
    recordsFetched: acquired.records,
    coveredUnderLock: acquired.alreadyCovered,
  };
}

// Manual run: npm run market:evidence (honours the same flags and budget).
if (isMainModule(import.meta.url)) {
  void runJobAsScript(JOB_NAME, () => acquirePredictionEvidence());
}
