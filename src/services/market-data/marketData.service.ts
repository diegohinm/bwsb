import { env, extendedHoursEnabled } from "../../config/env.js";
import { memoryCache } from "../cache/memoryCache.js";
import { increment } from "../../lib/metrics.js";
import { getMarketDataProvider, mockMarketDataProvider } from "./marketDataProvider.factory.js";
import { computeStoredMovers, type MoversScope } from "./storedMovers.service.js";
import { currentSession, isRegularSession, round2, regularChangePct } from "./marketData.util.js";
import { isExtendedHoursSession } from "./marketData.types.js";
import type {
  CandleTimeframe,
  MarketCandle,
  MarketDataDisplayMode,
  MarketDataProviderStatus,
  MarketMover,
  MarketQuote,
  MarketSession,
  OptionChainResponse,
} from "./marketData.types.js";

/**
 * Market data access point + LEGAL-SAFETY chokepoint. Routes call THIS module,
 * never a provider directly, so that caching, mock fallback, and — critically —
 * license gating / display-mode labeling are applied uniformly for every
 * provider. No caller can accidentally present mock as real or unlicensed
 * real-time data as public.
 */

const TTL = env.MARKET_DATA_CACHE_TTL_SECONDS;
// Options are cached longer than equities. Internal default — no env var.
const OPTIONS_TTL = 60;

// ── Safety flags (internal defaults — see providers/databento.config.ts) ─────
// Public real-time / options-real-time display stay OFF: data is presented as
// delayed / EOD / demo and NEVER labeled real-time without a deliberate code
// change. `MARKET_DATA_MODE=realtime` alone does not lift this — the internal
// PUBLIC_REALTIME gate must also be true.
const PUBLIC_REALTIME = false;
const PUBLIC_OPTIONS_REALTIME = false;
export const realtimeEnabled = PUBLIC_REALTIME && env.MARKET_DATA_MODE === "realtime";
export const optionsRealtimeEnabled = PUBLIC_OPTIONS_REALTIME;
// Overnight support is provided by the Databento overnight dataset. It requires
// BOTH the extended-hours feature flag and a configured Databento provider — the
// flag alone decides whether the overnight dataset is ever requested at all.
// With ENABLE_EXTENDED_HOURS=false this is permanently false, no overnight
// dataset call is made, and the status payload reports the capability as off.
export const overnightEnabled =
  extendedHoursEnabled && env.MARKET_DATA_PROVIDER === "databento";

const WARN_DELAYED = "Market data is delayed (safe mode), not real-time.";
const WARN_OPTIONS = "Options data is delayed/EOD, not real-time.";
const WARN_FALLBACK = "Databento market data unavailable. Showing demo data.";
const WARN_MISCONFIGURED =
  "Databento is not configured (missing API key). Showing demo data.";
const WARN_OVERNIGHT_FALLBACK = "Databento overnight data unavailable. Showing demo data.";

/** Effective equities display mode. `realtime` downgrades to `delayed` in safe mode. */
function equityDisplayMode(): MarketDataDisplayMode {
  if (env.MARKET_DATA_MODE === "realtime" && !realtimeEnabled) return "delayed";
  return env.MARKET_DATA_MODE;
}
/** Effective options display mode (EOD unless options real-time is enabled). */
function optionsDisplayMode(): MarketDataDisplayMode {
  return optionsRealtimeEnabled ? "realtime" : "end_of_day";
}

// ── Diagnostics (admin/status) ───────────────────────────────────────────────
type Diagnostics = {
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  usingMockFallback: boolean;
};
const diagnostics: Diagnostics = {
  lastSuccessAt: null,
  lastErrorAt: null,
  lastError: null,
  usingMockFallback: false,
};

function recordError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  diagnostics.lastErrorAt = new Date().toISOString();
  diagnostics.lastError = msg;
  increment("databento_errors");
  return msg;
}
function recordSuccess(usingMock: boolean): void {
  diagnostics.lastSuccessAt = new Date().toISOString();
  diagnostics.usingMockFallback = usingMock;
}

function isMockProvider(): boolean {
  return env.MARKET_DATA_PROVIDER === "mock";
}

// ── Status ───────────────────────────────────────────────────────────────────

/** Provider status with EFFECTIVE (license-aware) capability flags. */
/**
 * COUNT EVERY UPSTREAM REQUEST, at the one place they are all made.
 *
 * Placed here rather than in the callers because the question this answers —
 * "did serving that page cost a provider request?" — must not depend on
 * remembering to instrument a new caller. `databento_requests` on the API
 * process is expected to stay at ZERO after this refactor; the worker's is
 * expected to be the only one that moves.
 *
 * The name says Databento because that is the provider in use; it counts
 * whatever `MARKET_DATA_PROVIDER` names, mock excluded (mock calls never reach
 * these lines).
 */
function countProviderRequest(symbols: number): void {
  increment("databento_requests");
  increment("databento_symbols_requested", Math.max(0, symbols));
}

export async function getMarketProviderStatus(): Promise<MarketDataProviderStatus> {
  const provider = getMarketDataProvider();
  let base: MarketDataProviderStatus;
  try {
    base = await provider.getStatus();
  } catch (err) {
    base = {
      provider: provider.name,
      status: "error",
      displayMode: "mock",
      realtimeEnabled: false,
      optionsRealtimeEnabled: false,
      overnightEnabled: false,
      source: provider.name,
      message: recordError(err),
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    ...base,
    // Effective, license-aware flags override whatever the provider reported.
    displayMode: isMockProvider()
      ? "mock"
      : base.status === "ready"
        ? equityDisplayMode()
        : "mock",
    realtimeEnabled,
    optionsRealtimeEnabled,
    overnightEnabled,
  };
}

/** Full diagnostics blob for /api/market-data/status and admin. No secrets. */
export async function getMarketDataDiagnostics() {
  const status = await getMarketProviderStatus();
  return {
    ...status,
    configuredProvider: env.MARKET_DATA_PROVIDER,
    mode: env.MARKET_DATA_MODE,
    cacheTtlSeconds: TTL,
    optionsCacheTtlSeconds: OPTIONS_TTL,
    overnightSupported: overnightEnabled,
    lastSuccessAt: diagnostics.lastSuccessAt,
    lastErrorAt: diagnostics.lastErrorAt,
    lastError: diagnostics.lastError,
    usingMockFallback: diagnostics.usingMockFallback,
  };
}

// ── Quotes ───────────────────────────────────────────────────────────────────

/** Apply display-mode labeling + safe-mode warnings to a real-provider quote. */
function labelQuote(q: MarketQuote): MarketQuote {
  const mode = equityDisplayMode();
  return {
    ...q,
    displayMode: mode,
    isDelayed: mode !== "realtime",
    ...(mode === "delayed" ? { warning: WARN_DELAYED } : {}),
  };
}

export async function getQuote(symbol: string): Promise<MarketQuote> {
  const sym = symbol.toUpperCase();
  const mode = isMockProvider() ? "mock" : equityDisplayMode();
  const key = `quote:${env.MARKET_DATA_PROVIDER}:${sym}:${mode}`;
  const cached = memoryCache.get<MarketQuote>(key);
  if (cached) return cached;

  let result: MarketQuote;
  if (isMockProvider()) {
    result = await mockMarketDataProvider.getQuote(sym);
    recordSuccess(true);
  } else {
    try {
      countProviderRequest(1);
      const raw = await getMarketDataProvider().getQuote(sym);
      result = labelQuote(raw);
      recordSuccess(result.isMock);
    } catch (err) {
      const msg = recordError(err);
      result = await mockMarketDataProvider.getQuote(sym);
      result.warning = /not configured/i.test(msg) ? WARN_MISCONFIGURED : WARN_FALLBACK;
      recordSuccess(true);
    }
  }
  memoryCache.set(key, result, TTL);
  return result;
}

export async function getQuotes(symbols: string[]): Promise<MarketQuote[]> {
  const syms = symbols.map((s) => s.toUpperCase());
  const mode = isMockProvider() ? "mock" : equityDisplayMode();
  const key = `quotes:${env.MARKET_DATA_PROVIDER}:${syms.join(",")}:${mode}`;
  const cached = memoryCache.get<MarketQuote[]>(key);
  if (cached) return cached;

  let result: MarketQuote[];
  if (isMockProvider()) {
    result = await mockMarketDataProvider.getQuotes(syms);
    recordSuccess(true);
  } else {
    try {
      countProviderRequest(syms.length);
      const raw = await getMarketDataProvider().getQuotes(syms);
      const bySym = new Map(raw.map((q) => [q.symbol.toUpperCase(), labelQuote(q)]));
      // Backfill any symbol the provider didn't return with mock data.
      const missing = syms.filter((s) => !bySym.has(s));
      if (missing.length) {
        const mocks = await mockMarketDataProvider.getQuotes(missing);
        for (const m of mocks) bySym.set(m.symbol.toUpperCase(), { ...m, warning: WARN_FALLBACK });
      }
      result = syms.map((s) => bySym.get(s)!).filter(Boolean);
      recordSuccess(result.some((q) => q.isMock));
    } catch (err) {
      const msg = recordError(err);
      result = await mockMarketDataProvider.getQuotes(syms);
      const w = /not configured/i.test(msg) ? WARN_MISCONFIGURED : WARN_FALLBACK;
      result = result.map((q) => ({ ...q, warning: w }));
      recordSuccess(true);
    }
  }
  memoryCache.set(key, result, TTL);
  return result;
}

// ── Delayed ingestion (worker) ────────────────────────────────────────────────

/**
 * TRUE only when a live/real-time feed is explicitly licensed AND configured.
 * Everything else — including MARKET_DATA_MODE=delayed, the default — must use
 * the delayed HISTORICAL path: no live stream is opened and no real-time
 * entitlement is required.
 */
export const liveIngestionEnabled = realtimeEnabled;

/** Raised when the configured provider cannot serve delayed historical bars. */
export class DelayedIngestionUnsupportedError extends Error {
  constructor(provider: string) {
    super(`${provider} cannot serve delayed historical bars (getDelayedBars not implemented).`);
    this.name = "DelayedIngestionUnsupportedError";
  }
}

export interface DelayedQuoteIngestion {
  quotes: MarketQuote[];
  /** now − MARKET_DATA_DELAY_MINUTES: nothing newer than this is published. */
  cutoff: string;
  windowStart: string;
  /** min(cutoff, dataset availability end) — what was actually requested. */
  windowEnd: string;
  recordsFetched: number;
  /** True when the range had to be widened to reach the last trading session. */
  widened: boolean;
  session: MarketSession;
  marketOpen: boolean;
  /** Configured publication delay (the floor we always apply). */
  delayMinutes: number;
  /** How far the provider's historical data reaches, when known. */
  availableEnd: string | null;
  /** Symbols served entirely from stored coverage, with no paid request. */
  symbolsFromMemory: number;
  /** Paid provider requests made, when the provider tracks them. */
  providerRequests: number | null;
  /** What a stored close means; see DelayedBarsResult.closeBasis. */
  closeBasis: string | null;
  /** Symbols whose session is fully published and covered. */
  sessionFinalSymbols: number | null;
  /**
   * Bars discarded because they printed outside 09:30–16:00 ET while
   * ENABLE_EXTENDED_HOURS was off. Always 0 when the flag is on.
   */
  extendedHoursBarsDropped: number;
  /** Real age of the newest returned bar, in minutes. Null when none. */
  barAgeMinutes: number | null;
}

/**
 * Delayed quotes for the INGESTION WORKER, straight from the provider's
 * historical endpoint.
 *
 * Deliberately does NOT fall back to mock data: the caller needs to tell "the
 * provider published no new bar" (keep the previous snapshot) apart from "the
 * provider is broken" (report an error). Silently substituting demo prices would
 * destroy real stored quotes.
 *
 * An empty `quotes` array is a valid, non-error outcome — typical outside market
 * hours.
 */
export async function getDelayedQuotesForIngestion(
  symbols: string[],
): Promise<DelayedQuoteIngestion> {
  const provider = getMarketDataProvider();
  if (typeof provider.getDelayedBars !== "function") {
    throw new DelayedIngestionUnsupportedError(provider.name);
  }

  const delayMinutes = env.MARKET_DATA_DELAY_MINUTES;
  const cutoff = new Date(Date.now() - delayMinutes * 60_000).toISOString();
  const session = currentSession();
  const marketOpen = session !== "closed";

  countProviderRequest(symbols.length);
  const bars = await provider.getDelayedBars({ symbols, cutoffIso: cutoff });

  // Previous close → change / changePct. A provider that computes it on the
  // quote's own basis (Databento: the previous regular session's last 1m bar)
  // returns it with the bars; otherwise the provider's daily closes are asked.
  // Best-effort: a failure here must not cost us the quotes themselves.
  let previousCloses = bars.previousCloseBySymbol ?? new Map<string, number>();
  if (
    !bars.previousCloseBySymbol &&
    bars.latestBySymbol.size > 0 &&
    typeof provider.getPreviousDailyCloses === "function"
  ) {
    try {
      countProviderRequest(bars.latestBySymbol.size);
      previousCloses = await provider.getPreviousDailyCloses([...bars.latestBySymbol.keys()], cutoff);
    } catch (err) {
      recordError(err);
    }
  }

  const mode = equityDisplayMode();
  const nowMs = Date.now();
  let newestBarMs: number | null = null;

  const quotes: MarketQuote[] = [];
  let extendedHoursBarsDropped = 0;

  for (const [symbol, bar] of bars.latestBySymbol) {
    // The equities dataset can return bars printed outside 09:30–16:00 ET. With
    // extended hours disabled those are not ours to publish: drop them here so
    // the stored "latest" stays the last REGULAR-session bar rather than being
    // overwritten by an after-hours print stamped "closed".
    if (!extendedHoursEnabled && !isRegularSession(new Date(bar.observedAt))) {
      extendedHoursBarsDropped += 1;
      continue;
    }

    const previousClose = previousCloses.get(symbol) ?? null;
    const price = bar.close;
    const change = price != null && previousClose != null ? round2(price - previousClose) : null;
    const changePct = regularChangePct(price, previousClose);

    const barMs = Date.parse(bar.observedAt);
    const ageMinutes = Math.max(0, Math.round((nowMs - barMs) / 60_000));
    if (newestBarMs === null || barMs > newestBarMs) newestBarMs = barMs;

    // Truthful freshness: when the FEED lags further than our delay policy (a
    // historical dataset that ends at the previous session, a weekend, a
    // holiday), say the real age instead of implying the policy delay.
    const warning =
      ageMinutes > 2 * delayMinutes
        ? `Latest available bar is ${ageMinutes} minutes old (provider historical data ends ${bars.availableEnd ?? "earlier than now"}).`
        : WARN_DELAYED;

    quotes.push({
      symbol,
      assetType: "equity",
      provider: provider.name,
      source: provider.name,
      displayMode: mode,
      // The bar belongs to whatever session was live when it printed, which for
      // a widened window is NOT the current one.
      session: currentSession(new Date(bar.observedAt)),
      price,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      previousClose,
      change,
      changePct,
      volume: bar.volume,
      timestamp: bar.observedAt,
      isMock: false,
      isDelayed: true,
      warning,
    });
  }

  if (quotes.length > 0) recordSuccess(false);

  return {
    quotes,
    cutoff,
    windowStart: bars.windowStart,
    windowEnd: bars.windowEnd,
    recordsFetched: bars.recordsFetched,
    widened: bars.widened,
    session,
    marketOpen,
    delayMinutes,
    availableEnd: bars.availableEnd ?? null,
    symbolsFromMemory: bars.symbolsFromMemory ?? 0,
    providerRequests: bars.providerRequests ?? null,
    closeBasis: bars.closeBasis ?? null,
    sessionFinalSymbols: bars.sessionFinalSymbols ?? null,
    extendedHoursBarsDropped,
    barAgeMinutes:
      newestBarMs === null ? null : Math.max(0, Math.round((nowMs - newestBarMs) / 60_000)),
  };
}

// ── Candles ──────────────────────────────────────────────────────────────────

export async function getCandles(params: {
  symbol: string;
  timeframe: CandleTimeframe;
  from: string;
  to: string;
  session?: MarketSession | "all";
}): Promise<MarketCandle[]> {
  const sym = params.symbol.toUpperCase();
  const requestedSession = params.session ?? "all";
  // Coerced so an ?session=overnight candle request cannot reach the overnight
  // Databento dataset while the flag is off.
  const session =
    requestedSession === "all" ? "all" : providerSession(requestedSession);
  const key = `candles:${env.MARKET_DATA_PROVIDER}:${sym}:${params.timeframe}:${params.from}:${params.to}:${session}`;
  const cached = memoryCache.get<MarketCandle[]>(key);
  if (cached) return cached;

  let result: MarketCandle[];
  if (isMockProvider()) {
    result = await mockMarketDataProvider.getCandles({ ...params, symbol: sym });
    recordSuccess(true);
  } else {
    try {
      countProviderRequest(1);
      const raw = await getMarketDataProvider().getCandles({ ...params, symbol: sym });
      const mode = equityDisplayMode();
      result = raw.map((c) => ({ ...c, displayMode: mode, isDelayed: mode !== "realtime" }));
      recordSuccess(false);
    } catch (err) {
      recordError(err);
      result = await mockMarketDataProvider.getCandles({ ...params, symbol: sym });
      recordSuccess(true);
    }
  }
  memoryCache.set(key, result, TTL);
  return result;
}

// ── Movers ───────────────────────────────────────────────────────────────────

export interface MarketMoversMeta {
  provider: string;
  source: string;
  displayMode: MarketDataDisplayMode;
  isMock: boolean;
  warning: string | null;
}

export interface MarketMoversResponse {
  session: MarketSession;
  provider: string;
  source: string;
  displayMode: MarketDataDisplayMode;
  isMock: boolean;
  overnightEnabled: boolean;
  updatedAt: string;
  /** Publication delay in minutes — drives the "Delayed 15m" badge. */
  delayMinutes: number | null;
  warning?: string;
  // Structured provenance for clients that prefer a single meta object. Mirrors
  // the top-level fields (kept for backward compatibility).
  meta: MarketMoversMeta;
  movers: MarketMover[];
  /** What the ranking covers. Stored-quote movers rank the TRACKED universe only. */
  scope?: MoversScope;
}

/** Stamp each mover with its own source/session/displayMode so rows self-describe. */
function labelMovers(
  movers: MarketMover[],
  info: { session: MarketSession; source: string; displayMode: MarketDataDisplayMode },
): MarketMover[] {
  return movers.map((m) => ({
    ...m,
    session: info.session,
    source: info.source,
    displayMode: info.displayMode,
  }));
}

function buildMoversResponse(args: {
  session: MarketSession;
  provider: string;
  source: string;
  displayMode: MarketDataDisplayMode;
  isMock: boolean;
  updatedAt: string;
  warning?: string;
  movers: MarketMover[];
}): MarketMoversResponse {
  const { warning, ...rest } = args;
  return {
    ...rest,
    overnightEnabled,
    // Demo rows are not "delayed real data" — they have no delay to report.
    delayMinutes: args.isMock ? null : env.MARKET_DATA_DELAY_MINUTES,
    ...(warning ? { warning } : {}),
    meta: {
      provider: args.provider,
      source: args.source,
      displayMode: args.displayMode,
      isMock: args.isMock,
      warning: warning ?? null,
    },
    movers: labelMovers(args.movers, {
      session: args.session,
      source: args.source,
      displayMode: args.displayMode,
    }),
  };
}

/**
 * The session a provider call may actually use.
 *
 * With ENABLE_EXTENDED_HOURS off, any premarket/after-hours/overnight request is
 * served as "regular" instead. This is the single point that stops the overnight
 * Databento dataset from ever being requested.
 */
function providerSession(session: MarketSession): MarketSession {
  if (extendedHoursEnabled) return session;
  return isExtendedHoursSession(session) ? "regular" : session;
}

export async function getMarketMovers(params: {
  session: MarketSession | "all";
  limit?: number;
}): Promise<MarketMoversResponse> {
  const session: MarketSession = providerSession(
    params.session === "all" ? currentSession() : params.session,
  );
  const limit = params.limit ?? 10;
  const key = `movers:${env.MARKET_DATA_PROVIDER}:${session}:${limit}`;
  const cached = memoryCache.get<MarketMoversResponse>(key);
  if (cached) return cached;

  const updatedAt = new Date().toISOString();
  const isOvernight = session === "overnight";

  let resp: MarketMoversResponse;
  if (isMockProvider()) {
    const movers = await mockMarketDataProvider.getMarketMovers({ session, limit });
    resp = buildMoversResponse({
      session,
      provider: "mock",
      source: "mock",
      displayMode: "mock",
      isMock: true,
      updatedAt,
      movers,
    });
    recordSuccess(true);
  } else {
    try {
      // FROM STORAGE, never from the provider: Databento has no screener, and a
      // request path must not depend on one. The worker's stored quotes for the
      // tracked universe are ranked instead, and the response names that scope.
      const stored = await computeStoredMovers({ session, limit });
      const movers = stored.movers;
      const mode = equityDisplayMode();
      resp = {
        ...buildMoversResponse({
          session,
          provider: env.MARKET_DATA_PROVIDER,
          source: "stored_quotes",
          displayMode: mode,
          isMock: false,
          updatedAt: stored.scope.asOf ?? updatedAt,
          ...(mode === "delayed" ? { warning: WARN_DELAYED } : {}),
          movers,
        }),
        scope: stored.scope,
      };
      recordSuccess(false);
    } catch (err) {
      const msg = recordError(err);
      // Fall back to demo movers with a session-appropriate warning.
      const movers = await mockMarketDataProvider.getMarketMovers({ session, limit });
      const warning = isOvernight
        ? WARN_OVERNIGHT_FALLBACK
        : /not configured/i.test(msg)
          ? WARN_MISCONFIGURED
          : WARN_FALLBACK;
      resp = buildMoversResponse({
        session,
        provider: "mock",
        source: "mock",
        displayMode: "mock",
        isMock: true,
        updatedAt,
        warning,
        movers,
      });
      recordSuccess(true);
    }
  }
  memoryCache.set(key, resp, TTL);
  return resp;
}

// ── Option chain ─────────────────────────────────────────────────────────────

function labelOptionChain(chain: OptionChainResponse): OptionChainResponse {
  const mode = optionsDisplayMode();
  const isRealtime = mode === "realtime";
  return {
    ...chain,
    displayMode: mode,
    isDelayed: !isRealtime,
    ...(isRealtime ? {} : { warning: WARN_OPTIONS }),
    contracts: chain.contracts.map((c) => ({
      ...c,
      displayMode: mode,
      isDelayed: !isRealtime,
    })),
  };
}

export async function getOptionChain(params: {
  underlying: string;
  expiration?: string;
  type?: "call" | "put" | "all";
  minStrike?: number;
  maxStrike?: number;
}): Promise<OptionChainResponse> {
  const underlying = params.underlying.toUpperCase();
  const mode = isMockProvider() ? "mock" : optionsDisplayMode();
  const key = `options:${env.MARKET_DATA_PROVIDER}:${underlying}:${params.expiration ?? ""}:${params.type ?? "all"}:${params.minStrike ?? ""}:${params.maxStrike ?? ""}:${mode}`;
  const cached = memoryCache.get<OptionChainResponse>(key);
  if (cached) return cached;

  let result: OptionChainResponse;
  if (isMockProvider()) {
    result = await mockMarketDataProvider.getOptionChain({ ...params, underlying });
    recordSuccess(true);
  } else if (!env.MARKET_ON_DEMAND_EXTERNAL_FETCH) {
    // CENTRALIZED MARKET DATA: a user request never triggers a provider call.
    // Option chains are not stored by any worker yet, so the honest answer is
    // an empty chain that says why (no invented contracts, no paid request).
    result = unavailableOptionChain(
      underlying,
      "Option chains are not collected by the market-data worker yet. No option chain is shown.",
    );
  } else {
    try {
      countProviderRequest(1);
      const raw = await getMarketDataProvider().getOptionChain({ ...params, underlying });
      result = labelOptionChain(raw);
      recordSuccess(false);
    } catch (err) {
      const msg = recordError(err);
      // A real provider is configured and did not answer: an EMPTY chain that
      // says so. Demo contracts (strikes, premiums, Greeks) used to be served
      // here under a delayed-data caveat — on the API process, where the
      // provider guard always refuses, that meant every chain was invented
      // (QA-001, 2026-12-20: /api/options/RDDT/chain provider "mock").
      // Labeled demo chains remain for MARKET_DATA_PROVIDER=mock only (above).
      result = unavailableOptionChain(
        underlying,
        /not configured/i.test(msg)
          ? "Options provider is not configured. No option chain is shown."
          : "The options provider did not return a chain for this request. No option chain is shown.",
      );
    }
  }
  memoryCache.set(key, result, OPTIONS_TTL);
  return result;
}

/** No chain observed: no contracts, no expirations, nothing that reads as a quote. */
export function unavailableOptionChain(underlying: string, warning: string): OptionChainResponse {
  return {
    underlying,
    provider: env.MARKET_DATA_PROVIDER as OptionChainResponse["provider"],
    source: env.MARKET_DATA_PROVIDER,
    displayMode: optionsDisplayMode(),
    expirationDates: [],
    contracts: [],
    isMock: false,
    isDelayed: true,
    warning,
    updatedAt: new Date().toISOString(),
  };
}

export function clearMarketDataCache(): void {
  memoryCache.clear();
}
