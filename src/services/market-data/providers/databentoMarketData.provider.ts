import { env, extendedHoursEnabled } from "../../../config/env.js";
import { assertProviderCallsAllowed } from "../../../config/serviceRole.js";
import { backoffDelayMs } from "../../../lib/backoff.js";
import { assertJobLeaseHeld, leaseAwareSignal, sleepUnderLease } from "../../../lib/leaseFence.js";
import type { MarketDataProvider } from "../marketData.provider.js";
import { DATABENTO_CONFIG } from "./databento.config.js";
import { prisma } from "../../../lib/prisma.js";
import { currentSession, regularBarCutoff, round2 } from "../marketData.util.js";
import {
  acquireCoverage,
  aggregateMinuteBars,
  MINUTE_DERIVED_INTERVALS,
  prismaCoverageStore,
  storageInterval,
  type AcquisitionResult,
  type CoverageKey,
  type FetchedBar,
  type MarketCoverageStore,
  type Span,
  type StoredBar,
} from "../marketCoverage.js";
import { getUsMarketSessionStatus, latestRegularSessionOpen } from "../../market/usMarketCalendar.js";
import type {
  AssetType,
  CandleTimeframe,
  DelayedBar,
  DelayedBarsResult,
  MarketCandle,
  MarketDataProviderStatus,
  MarketMover,
  MarketQuote,
  MarketSession,
  OptionChainResponse,
} from "../marketData.types.js";

/**
 * Databento market data provider (first real equities/options upstream).
 *
 * IMPORTANT
 *  - Only the BACKEND calls Databento. DATABENTO_API_KEY is read from env here
 *    and NEVER returned to the client, logged, or embedded in a payload.
 *  - The provider does NOT decide legal display policy — the service layer
 *    (marketData.service) applies license gating, display-mode labeling, and
 *    mock fallback uniformly for every provider. This class only fetches and
 *    maps, and throws a typed error when misconfigured or on failure so the
 *    service can fall back to mock safely.
 *  - Datasets/schemas come from the internal DATABENTO_CONFIG (see
 *    databento.config.ts). Only the API key and the two dataset ids are env
 *    driven; every other value (base URL, schemas, options dataset, symbology
 *    types, live/real-time toggles) is a code default so the .env stays minimal.
 *  - Live streaming uses a different runtime/protocol (raw TCP + zstd DBN) that
 *    doesn't fit a request/response Express handler; it is intentionally left as
 *    a documented boundary (see `liveStreamTODO`). The REST/historical path below
 *    is the supported MVP surface.
 *
 * NOTE: Databento's exact HTTP timeseries response shape is account/schema
 * dependent and could not be validated live here. `mapRecord` reads defensively
 * and is the ONLY place to adjust if your account's fields differ.
 */

export class DatabentoNotConfiguredError extends Error {
  constructor(missing: string) {
    super(`Databento is not configured (missing ${missing}).`);
    this.name = "DatabentoNotConfiguredError";
  }
}

/**
 * Historical pulls for a whole watchlist move megabytes, and this provider is
 * driven by a BACKGROUND worker — nobody is waiting on an HTTP response, so the
 * budget is generous. (Measured: ~15-20s for multi-day 1-minute ranges.)
 */
const REQUEST_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = 800;

/** Delay before retry `attempt` (0-based): exponential from RETRY_DELAY_MS, with jitter. */
function retryDelayMs(attempt: number): number {
  return backoffDelayMs(attempt, { baseMs: RETRY_DELAY_MS, maxMs: 8_000 });
}

/** A non-2xx answer whose retry decision was already made. */
class DatabentoHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabentoHttpError";
  }
}

/** Narrow window tried first for delayed bars: the end of the last session. */
const DELAYED_LOOKBACK_MINUTES = 90;
/** Widened window: reaches back over the whole regular session before the end. */
const SESSION_LOOKBACK_MS = 12 * 60 * 60_000;
/** The dataset's daily range boundary moves once a day; don't re-ask on every refresh. */
const RANGE_CACHE_MS = 10 * 60_000;
/**
 * The live publication edge moves every few minutes during a session (measured
 * 2026-12-30 in 10-minute steps), so it is re-probed far more often than the
 * daily range — still a free metadata call, at most one per schema per minute.
 */
const LIVE_EDGE_CACHE_MS = 60_000;
/** Any symbol the equities dataset always carries will do for the edge probe. */
const LIVE_EDGE_PROBE_SYMBOL = "SPY";
/** Symbol → instrument_id mappings are stable within a trading day. */
const SYMBOLOGY_CACHE_MS = 12 * 60 * 60_000;
/** Symbology is resolved over this many days back, to span long closures. */
const SYMBOLOGY_LOOKBACK_DAYS = 5;

/** Per-dataset availability range cache (module scope: one worker process). */
const rangeCache = new Map<
  string,
  { end: string | null; bySchema: Record<string, string>; expiresAt: number }
>();
/** Per dataset+schema live publication edge (see probeLiveAvailableEnd). */
const liveEdgeCache = new Map<string, { end: string | null; expiresAt: number }>();
/** Per-day symbology cache: instrument_id → raw symbol. */
const symbologyCache = new Map<string, { map: Map<number, string>; expiresAt: number }>();

/*
 * PAID ANSWERS ARE NOT BOUGHT TWICE — and the protection is PERSISTENT.
 *
 * This provider used to remember paid answers in a module-scope memo that
 * expired after six hours and on every restart. Only the daily (T+1) range
 * boundary was trusted then, so the request window stayed fixed for about a
 * day and each expiry re-bought it: 23 of the 26 paid runs measured
 * 2026-12-23..30 were such re-buys.
 *
 * Every paid timeseries request now goes through `acquireCoverage`
 * (marketCoverage.ts): only intervals missing from `market_data_coverage` and
 * already published are requested; the bars go to market_candles and the
 * coverage is written in the same transaction; concurrent workers serialize on
 * a job_leases lock. Quotes, previous closes and candles are then READ from the
 * stored bars.
 */

/** Test hook: forget the free metadata caches (dataset range, symbology). */
export function __resetDatabentoCachesForTests(): void {
  rangeCache.clear();
  liveEdgeCache.clear();
  symbologyCache.clear();
}

/**
 * Databento returns nanosecond precision ("…T00:00:00.000000000Z"), which
 * Date.parse rejects; trim to milliseconds. Null for anything unparseable.
 */
function normalizeNanoIso(v: string | undefined): string | null {
  if (!v) return null;
  const trimmed = v.replace(/(\.\d{3})\d+Z$/, "$1Z");
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function storedToDelayed(bar: StoredBar): DelayedBar {
  return {
    symbol: bar.symbol,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    observedAt: bar.timestamp.toISOString(),
  };
}

/** The regular session before the one that opened at `open`: [open, close). */
function previousRegularSession(open: Date): { open: Date; close: Date } | null {
  const prevOpen = latestRegularSessionOpen(new Date(open.getTime() - 1));
  const close = prevOpen && getUsMarketSessionStatus(prevOpen).sessionClose;
  return prevOpen && close ? { open: prevOpen, close: new Date(close) } : null;
}

type DbRecord = Record<string, unknown>;

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  return null;
}

/**
 * Databento JSON encodes prices as FIXED-POINT integers with a 1e-9 scale
 * (181.35 arrives as 181350000000). Some accounts/gateways emit already-scaled
 * decimals instead, so the scale is detected rather than assumed: a value with no
 * decimal point and an implausible magnitude for an equity price is divided by
 * 1e9. This is the one place to adjust if your account differs.
 */
const PRICE_SCALE = 1e9;
const FIXED_POINT_THRESHOLD = 1e6;

function price(v: unknown): number | null {
  const raw = num(v);
  if (raw === null) return null;
  const looksDecimal = typeof v === "string" && v.includes(".");
  if (!looksDecimal && Math.abs(raw) >= FIXED_POINT_THRESHOLD) {
    return round2(raw / PRICE_SCALE);
  }
  return round2(raw);
}

/**
 * Databento timestamps (`ts_event`) are nanoseconds since the Unix epoch, often
 * as a string to survive JSON's 2^53 limit. Returns an ISO string, or null when
 * the value is unusable — storing a raw nanosecond count as a timestamptz would
 * be rejected by Postgres.
 */
function tsToIso(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === "string" && v.includes("-")) {
    // Already an ISO-like string.
    const parsed = Date.parse(v);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  const asString = String(v).trim();
  if (!/^\d+$/.test(asString)) return null;
  try {
    const ms = Number(BigInt(asString) / 1_000_000n);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}


export class DatabentoMarketDataProvider implements MarketDataProvider {
  readonly name = "databento" as const;

  /** Persistent coverage + bar store. Injected by tests (memoryCoverageStore). */
  constructor(private readonly coverage: MarketCoverageStore = prismaCoverageStore) {}

  private coverageKey(dataset: string, schema: string, interval: CandleTimeframe): CoverageKey {
    return { provider: "databento", dataset, schema, interval };
  }

  private get apiKey(): string | undefined {
    return env.DATABENTO_API_KEY;
  }
  private get baseUrl(): string {
    return DATABENTO_CONFIG.baseUrl.replace(/\/+$/, "");
  }
  private get equitiesDataset(): string {
    return DATABENTO_CONFIG.equitiesDataset;
  }

  /**
   * Ready when the API key is present. The equities/overnight datasets always
   * have internal defaults, so the API key is the only thing that can be missing.
   */
  private get configured(): boolean {
    return Boolean(this.apiKey);
  }

  private missing(): string {
    if (!this.apiKey) return "DATABENTO_API_KEY";
    return "";
  }

  async getStatus(): Promise<MarketDataProviderStatus> {
    const updatedAt = new Date().toISOString();
    if (!this.configured) {
      return {
        provider: "databento",
        status: "misconfigured",
        displayMode: "mock",
        realtimeEnabled: false,
        optionsRealtimeEnabled: false,
        overnightEnabled: false,
        source: "databento",
        message: `${this.missing()} is not set — falling back to demo data.`,
        updatedAt,
      };
    }
    return {
      provider: "databento",
      status: "ready",
      displayMode: "delayed",
      realtimeEnabled: false, // effective value is computed by the service from license flags
      optionsRealtimeEnabled: false,
      overnightEnabled: false,
      source: "databento",
      message: "Databento provider configured.",
      updatedAt,
    };
  }

  /**
   * Latest available quote for one symbol. Backed by the same historical bars as
   * the ingestion path — Databento has no "current quote" REST endpoint, and the
   * live feed is intentionally not wired (see class docs).
   */
  async getQuote(symbol: string): Promise<MarketQuote> {
    const [quote] = await this.getQuotes([symbol]);
    if (!quote) throw new Error(`Databento returned no bar for ${symbol.toUpperCase()}`);
    return quote;
  }

  async getQuotes(symbols: string[]): Promise<MarketQuote[]> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());
    const upper = symbols.map((s) => s.toUpperCase());
    // No artificial cutoff here: the service layer owns the delay policy. The
    // dataset's own availability end still applies inside getDelayedBars.
    const bars = await this.getDelayedBars({
      symbols: upper,
      cutoffIso: new Date().toISOString(),
    });
    return upper
      .map((s) => bars.latestBySymbol.get(s))
      .filter((b): b is DelayedBar => Boolean(b))
      .map((bar) => this.barToQuote(bar));
  }

  /** Shape a bar as a quote. Change/changePct need a daily close — see service. */
  private barToQuote(bar: DelayedBar): MarketQuote {
    return {
      symbol: bar.symbol,
      assetType: guessAssetType(bar.symbol),
      provider: "databento",
      source: "databento",
      displayMode: "delayed", // service overrides only when licensed
      session: currentSession(new Date(bar.observedAt)),
      price: bar.close,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      previousClose: null,
      change: null,
      changePct: null,
      volume: bar.volume,
      timestamp: bar.observedAt,
      isMock: false,
      isDelayed: true,
    };
  }

  /**
   * Candles for [from, to), READ from market_candles after buying only the
   * part not yet covered. The end is clamped to the dataset's published range
   * (asking past it is a 422 that used to fail every CANDLES job silently).
   */
  async getCandles(params: {
    symbol: string;
    timeframe: CandleTimeframe;
    from: string;
    to: string;
    session?: MarketSession | "all";
  }): Promise<MarketCandle[]> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());
    const symbol = params.symbol.toUpperCase();
    await this.acquireCandles(params);
    const stored = await this.coverage.bars(storageInterval(params.timeframe), [symbol], {
      start: Date.parse(params.from),
      end: Date.parse(params.to),
    });
    const minutes = MINUTE_DERIVED_INTERVALS[params.timeframe];
    const bars = stored.get(symbol) ?? [];
    return (minutes ? aggregateMinuteBars(bars, minutes) : bars).map((b) => ({
      symbol,
      provider: "databento",
      source: "databento",
      displayMode: "delayed",
      open: b.open ?? 0,
      high: b.high ?? 0,
      low: b.low ?? 0,
      close: b.close ?? 0,
      volume: b.volume ?? 0,
      timestamp: b.timestamp.toISOString(),
      isMock: false,
      isDelayed: true,
    }));
  }

  /**
   * Make [from, to) covered for one symbol and interval, buying only what is
   * missing and published. Throws on a provider or storage failure, so a
   * CANDLES job is retried instead of being recorded as done.
   */
  async acquireCandles(params: {
    symbol: string;
    timeframe: CandleTimeframe;
    from: string;
    to: string;
    session?: MarketSession | "all";
  }): Promise<AcquisitionResult> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());
    // Overnight candles come from the dedicated overnight dataset/schema.
    const overnight = params.session === "overnight";
    const dataset = overnight ? DATABENTO_CONFIG.overnightDataset : this.equitiesDataset;
    const schema = overnight ? DATABENTO_CONFIG.overnightSchema : ohlcvSchema(params.timeframe);
    const published = await this.datasetAvailableEnd(schema, dataset);
    if (!published) throw new Error(`Databento ${dataset} ${schema}: publication end unknown; nothing requested`);
    const span: Span = { start: Date.parse(params.from), end: Date.parse(params.to) };
    if (Number.isNaN(span.start) || Number.isNaN(span.end)) throw new Error("invalid candle range");
    return acquireCoverage({
      store: this.coverage,
      // 5m/15m buy and store MINUTES, under the 1m key the quote path and 1m
      // charts already fill: one purchase per minute, whoever asks first.
      key: this.coverageKey(dataset, schema, storageInterval(params.timeframe)),
      symbols: [params.symbol.toUpperCase()],
      span,
      publishedThrough: new Date(published),
      fetch: (symbols, s) => this.fetchBars(dataset, schema, symbols, s),
    });
  }

  /**
   * RESOLUTION EVIDENCE (jobs/acquirePredictionEvidence.job.ts): regular-session
   * 1-minute bars for several symbols, one call per requested span carrying
   * every symbol that misses it. Coverage-based like every other purchase:
   * under the dataset/schema acquisition lock, minus what market_data_coverage
   * already proves, never past the publication edge — so a covered minute is
   * never bought twice, whoever asked for it first.
   */
  async acquireMinuteSpans(
    requests: ReadonlyArray<{ span: Span; symbols: readonly string[] }>,
  ): Promise<{ requests: number; records: number; alreadyCovered: number; fetched: AcquisitionResult["fetched"] }> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());
    const total = { requests: 0, records: 0, alreadyCovered: 0, fetched: [] as AcquisitionResult["fetched"] };
    if (requests.length === 0) return total;
    const dataset = this.equitiesDataset;
    const schema = ohlcvSchema("1m");
    const published = await this.datasetAvailableEnd(schema, dataset);
    if (!published) throw new Error(`Databento ${dataset} ${schema}: publication end unknown; nothing requested`);
    for (const request of requests) {
      const acquired = await acquireCoverage({
        store: this.coverage,
        key: this.coverageKey(dataset, schema, "1m"),
        symbols: request.symbols,
        span: request.span,
        publishedThrough: new Date(published),
        fetch: (symbols, s) => this.fetchBars(dataset, schema, symbols, s),
      });
      total.requests += acquired.requests;
      total.records += acquired.records;
      total.alreadyCovered += acquired.alreadyCovered;
      total.fetched.push(...acquired.fetched);
    }
    return total;
  }

  async getMarketMovers(params: {
    session: MarketSession | "all";
    limit?: number;
  }): Promise<MarketMover[]> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());
    // Databento is a raw market-data feed, not a curated "movers" screener.
    // Computing movers (day OR overnight, via DATABENTO_OVERNIGHT_DATASET)
    // requires a universe scan + ranking batch job that is out of scope for the
    // request path — surface as unavailable so the service falls back to the mock
    // movers (with the right warning) instead of blocking the page.
    const scope = params.session === "overnight" ? "overnight " : "";
    throw new Error(`Databento ${scope}movers require a batch screener job (not implemented)`);
  }

  async getOptionChain(_params: {
    underlying: string;
    expiration?: string;
    type?: "call" | "put" | "all";
    minStrike?: number;
    maxStrike?: number;
  }): Promise<OptionChainResponse> {
    if (!this.apiKey) throw new DatabentoNotConfiguredError("DATABENTO_API_KEY");
    // A full OPRA chain reconstruction from raw records is a substantial job and
    // is OPRA-license sensitive; keep it behind the service's options gating and
    // fall back to mock/EOD until a chain-builder is implemented. The options
    // dataset/schema live in DATABENTO_CONFIG, not the environment.
    throw new Error("Databento option-chain reconstruction not implemented");
  }

  // ── Delayed (historical) ingestion path ────────────────────────────────────

  /**
   * DELAYED QUOTES — the path the ingestion worker uses.
   *
   * The newest OHLCV-1m bar strictly before the window end E, per symbol,
   * where E = min(cutoff, the dataset's published end), bounded by the regular
   * close. Databento's `ts_event` is the bar's inclusive START and get_range's
   * `end` is exclusive, so with E = 16:00 ET the 15:59 bar (covering
   * 15:59:00–16:00:00) is the last one included, and on an early close the
   * 12:59 bar. The bar starting AT the bell, which carries the closing-auction
   * prints, is not part of the regular session window (see `closeBasis`).
   *
   * Two windows, narrow → wide, only for symbols still without a bar:
   *   1. E − 90 minutes → E   (the end of the session)
   *   2. E − 12 hours  → E    (the whole regular session)
   * Each is acquired through coverage: an interval already bought costs nothing.
   * (A third, ohlcv-1d tier was dropped: a UTC-day bar is stamped 00:00Z, which
   * the regular-session filter always discarded, so it was paid for nothing.)
   *
   * An empty result is NOT an error: the market produced no bar in range.
   */
  async getDelayedBars(params: {
    symbols: string[];
    cutoffIso: string;
    lookbackMinutes?: number;
    wideLookbackDays?: number;
  }): Promise<DelayedBarsResult> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());

    const symbols = [...new Set(params.symbols.map((s) => s.toUpperCase()))];
    const schema = DATABENTO_CONFIG.equitiesSchema;
    const cutoffMs = Date.parse(params.cutoffIso);
    const lookbackMinutes = params.lookbackMinutes ?? DELAYED_LOOKBACK_MINUTES;

    // A historical dataset publishes up to its own availability end, which lags
    // real time by minutes, not a day: get_dataset_range reports the daily
    // boundary (05:00Z for ohlcv-1m), but the current session is served up to a
    // live edge minutes behind the clock (see datasetAvailableEnd). Asking past
    // the edge is a hard 422.
    const availableEnd = await this.datasetAvailableEnd(schema);
    const availableEndMs = availableEnd ? Date.parse(availableEnd) : cutoffMs;
    const availableMs = Math.min(cutoffMs, availableEndMs);
    const effectiveEndMs = extendedHoursEnabled ? availableMs : regularBarCutoff(availableMs);
    const effectiveEnd = new Date(effectiveEndMs).toISOString();
    const key = this.coverageKey(this.equitiesDataset, schema, "1m");
    const publishedThrough = new Date(effectiveEndMs);

    const latestBySymbol = new Map<string, DelayedBar>();
    const boughtFor = new Set<string>();
    let recordsFetched = 0;
    let providerRequests = 0;
    let widestStart = effectiveEndMs;
    let tiersUsed = 0;

    for (const spanMs of [lookbackMinutes * 60_000, SESSION_LOOKBACK_MS]) {
      const pending = symbols.filter((s) => !latestBySymbol.has(s));
      if (pending.length === 0) break;
      tiersUsed += 1;
      const span: Span = { start: effectiveEndMs - spanMs, end: effectiveEndMs };
      widestStart = Math.min(widestStart, span.start);
      const acquired = await acquireCoverage({
        store: this.coverage,
        key,
        symbols: pending,
        span,
        publishedThrough,
        fetch: (batch, s) => {
          for (const symbol of batch) boughtFor.add(symbol);
          return this.fetchBars(this.equitiesDataset, schema, batch, s, effectiveEnd);
        },
      });
      recordsFetched += acquired.records;
      providerRequests += acquired.requests;
      const stored = await this.coverage.bars("1m", pending, span);
      for (const [symbol, bars] of stored) {
        const last = bars[bars.length - 1];
        if (last && last.timestamp.getTime() < effectiveEndMs) latestBySymbol.set(symbol, storedToDelayed(last));
      }
    }

    // Previous regular close on the SAME basis as the quote. Best-effort: a
    // failure must not cost the quotes themselves.
    let previousCloseBySymbol = new Map<string, number>();
    try {
      const prev = await this.previousRegularCloses(latestBySymbol, boughtFor);
      previousCloseBySymbol = prev.closes;
      recordsFetched += prev.records;
      providerRequests += prev.requests;
    } catch (err) {
      console.error(`[databento] previous regular close unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }

    // A bar's session is final when the window reached that session's close.
    let sessionFinalSymbols = 0;
    for (const bar of latestBySymbol.values()) {
      const open = latestRegularSessionOpen(new Date(bar.observedAt));
      const close = open && getUsMarketSessionStatus(open).sessionClose;
      if (close && Date.parse(close) <= effectiveEndMs) sessionFinalSymbols += 1;
    }

    return {
      latestBySymbol,
      windowStart: new Date(widestStart).toISOString(),
      windowEnd: effectiveEnd,
      recordsFetched,
      widened: tiersUsed > 1,
      availableEnd,
      symbolsFromMemory: symbols.length - boughtFor.size,
      providerRequests,
      previousCloseBySymbol,
      closeBasis: "last_regular_1m_bar",
      sessionFinalSymbols,
    };
  }

  /**
   * The previous REGULAR session's last one-minute bar close, per symbol: the
   * same basis as the quote, so change and changePct compare like with like.
   * (They used to compare against the previous UTC-date ohlcv-1d close, which
   * includes extended-hours trades up to 19:00 ET.) In steady state that
   * session's tail was bought the day before, so this costs nothing.
   */
  private async previousRegularCloses(
    latest: Map<string, DelayedBar>,
    boughtFor: Set<string>,
  ): Promise<{ closes: Map<string, number>; requests: number; records: number }> {
    const groups = new Map<number, { open: Date; close: Date; symbols: string[] }>();
    for (const [symbol, bar] of latest) {
      const open = latestRegularSessionOpen(new Date(bar.observedAt));
      const prev = open && previousRegularSession(open);
      if (!prev) continue;
      const group = groups.get(prev.close.getTime()) ?? { ...prev, symbols: [] };
      group.symbols.push(symbol);
      groups.set(prev.close.getTime(), group);
    }
    const schema = DATABENTO_CONFIG.equitiesSchema;
    const key = this.coverageKey(this.equitiesDataset, schema, "1m");
    const closes = new Map<string, number>();
    let requests = 0;
    let records = 0;
    for (const group of groups.values()) {
      const closeMs = group.close.getTime();
      for (const span of [
        { start: closeMs - DELAYED_LOOKBACK_MINUTES * 60_000, end: closeMs },
        { start: group.open.getTime(), end: closeMs },
      ]) {
        const pending = group.symbols.filter((s) => !closes.has(s));
        if (pending.length === 0) break;
        const acquired = await acquireCoverage({
          store: this.coverage,
          key,
          symbols: pending,
          span,
          publishedThrough: group.close,
          fetch: (batch, s) => {
            for (const symbol of batch) boughtFor.add(symbol);
            return this.fetchBars(this.equitiesDataset, schema, batch, s, group.close.toISOString());
          },
        });
        requests += acquired.requests;
        records += acquired.records;
        const stored = await this.coverage.bars("1m", pending, span);
        for (const [symbol, bars] of stored) {
          const last = bars[bars.length - 1];
          if (last?.close != null) closes.set(symbol, last.close);
        }
      }
    }
    return { closes, requests, records };
  }

  /**
   * One paid timeseries request, mapped to bars. A single symbol needs no
   * symbology (every record is it); several are mapped back from instrument_id.
   */
  private async fetchBars(
    dataset: string,
    schema: string,
    symbols: string[],
    span: Span,
    symbologyOn: string = new Date(span.end).toISOString(),
  ): Promise<FetchedBar[]> {
    const single = symbols.length === 1 ? symbols[0]! : null;
    const symbolById = single ? undefined : await this.resolveInstrumentIds(symbols, symbologyOn);
    const rows = await this.request({
      dataset,
      symbols: symbols.join(","),
      schema,
      start: new Date(span.start).toISOString(),
      end: new Date(span.end).toISOString(),
    });
    const out: FetchedBar[] = [];
    for (const r of rows) {
      const bar = toDelayedBar(single ? { ...r, symbol: single } : r, symbolById);
      if (!bar) continue;
      out.push({
        symbol: bar.symbol,
        timestamp: new Date(bar.observedAt),
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      });
    }
    return out;
  }

  /**
   * FREE metadata ("Access to metadata, symbology, and account management is
   * free" — Databento metered pricing): the equities dataset's publication end.
   * Cached for RANGE_CACHE_MS like every other availability lookup.
   */
  async publishedThrough(): Promise<string | null> {
    if (!this.configured) return null;
    return this.datasetAvailableEnd(DATABENTO_CONFIG.equitiesSchema);
  }

  /**
   * FREE metadata: per-date condition of the equities dataset. Databento marks
   * a date `available`, `degraded`, `pending` or `missing`, and
   * `last_modified_date` says when any schema for that date was last
   * (re)generated. A date modified after our coverage was fetched is a
   * candidate correction for the operator (market:coverage revisions).
   */
  async datasetConditions(
    startDate: string,
    endDate: string,
  ): Promise<{ date: string; condition: string; lastModifiedDate: string | null }[]> {
    if (!this.configured) throw new DatabentoNotConfiguredError(this.missing());
    const rows = await this.getJson<{ date?: string; condition?: string; last_modified_date?: string | null }[]>(
      "metadata.get_dataset_condition",
      { dataset: this.equitiesDataset, start_date: startDate, end_date: endDate },
    );
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => typeof r.date === "string")
      .map((r) => ({ date: r.date!, condition: r.condition ?? "unknown", lastModifiedDate: r.last_modified_date ?? null }));
  }

  /**
   * How far this dataset's data actually goes, for one schema: the later of the
   * daily range boundary and the live publication edge, never past now.
   *
   * WHY TWO SOURCES. `metadata.get_dataset_range` reports the boundary of the
   * last fully published day — for EQUS.MINI ohlcv-1m, 05:00Z — and trusting it
   * alone made every intraday refresh fetch nothing newer than the previous
   * session (T+1). The historical API in fact serves the current session up to
   * a live edge a few minutes behind the clock: measured 2026-12-30 with free
   * metadata calls, get_dataset_range said 05:00Z while SPY ohlcv-1m was
   * servable to 21:10Z at 21:14Z and to 21:20Z at 21:30Z (390 regular-session
   * bars counted for the day). The edge is probed separately
   * (probeLiveAvailableEnd); if the probe fails the daily boundary still holds,
   * which is the old, safe behavior.
   */
  private async datasetAvailableEnd(
    schema: string,
    dataset: string = this.equitiesDataset,
  ): Promise<string | null> {
    const daily = await this.datasetRangeEnd(schema, dataset);
    const live = await this.probeLiveAvailableEnd(schema, dataset);
    const best = Math.max(daily ? Date.parse(daily) : -Infinity, live ? Date.parse(live) : -Infinity);
    if (!Number.isFinite(best)) return null;
    // Never past the clock: an edge from a skewed upstream clock cannot make a
    // bar that has not happened yet look published.
    return new Date(Math.min(best, Date.now())).toISOString();
  }

  /** The daily range boundary from get_dataset_range. Cached RANGE_CACHE_MS. */
  private async datasetRangeEnd(schema: string, dataset: string): Promise<string | null> {
    const cached = rangeCache.get(dataset);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.bySchema[schema] ?? cached.end;
    }

    const payload = await this.getJson<{
      start?: string;
      end?: string;
      schema?: Record<string, { start?: string; end?: string }>;
    }>("metadata.get_dataset_range", { dataset });

    const bySchema: Record<string, string> = {};
    for (const [name, r] of Object.entries(payload.schema ?? {})) {
      const end = normalizeNanoIso(r?.end);
      if (end) bySchema[name] = end;
    }
    const end = normalizeNanoIso(payload.end);
    rangeCache.set(dataset, {
      end,
      bySchema,
      expiresAt: Date.now() + RANGE_CACHE_MS,
    });
    return bySchema[schema] ?? end;
  }

  /**
   * FREE probe of the live publication edge for one schema.
   *
   * A `metadata.get_record_count` (metadata is free) whose `end` lies in the
   * future is refused with 422 `data_end_after_available_end`, and the refusal
   * carries the exact edge in `detail.payload.available_end` (observed
   * 2026-12-30; not a documented contract, so anything else — another status,
   * another case, no payload, a network error — returns null and the daily
   * boundary applies). Cached LIVE_EDGE_CACHE_MS, failures included, so a
   * broken probe costs one request a minute, not one per job.
   */
  private async probeLiveAvailableEnd(schema: string, dataset: string): Promise<string | null> {
    const cacheKey = `${dataset}:${schema}`;
    const cached = liveEdgeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.end;

    // Same gate as every other Databento call: never from the API process.
    assertProviderCallsAllowed("Databento");
    let end: string | null = null;
    try {
      const now = Date.now();
      const params = new URLSearchParams({
        dataset,
        symbols: LIVE_EDGE_PROBE_SYMBOL,
        schema,
        stype_in: DATABENTO_CONFIG.stypeIn,
        start: new Date(now - 60 * 60_000).toISOString(),
        end: new Date(now + 60 * 60_000).toISOString(),
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(`${this.baseUrl}/metadata.get_record_count?${params}`, {
          signal: leaseAwareSignal(controller.signal),
          headers: { Authorization: this.authHeader() },
        });
        if (res.status === 422) {
          const body = (await res.json().catch(() => null)) as {
            detail?: { case?: string; payload?: { available_end?: string } };
          } | null;
          if (body?.detail?.case === "data_end_after_available_end") {
            end = normalizeNanoIso(body.detail.payload?.available_end);
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // The probe is an optimization over the daily boundary; a lost lease is
      // the one failure that must still stop the job.
      assertJobLeaseHeld();
      end = null;
    }
    liveEdgeCache.set(cacheKey, { end, expiresAt: Date.now() + LIVE_EDGE_CACHE_MS });
    return end;
  }

  /** instrument_id → raw symbol, for the day the bars belong to. Cached. */
  private async resolveInstrumentIds(
    symbols: string[],
    onIso: string,
  ): Promise<Map<number, string>> {
    const day = onIso.slice(0, 10);
    const cacheKey = `${this.equitiesDataset}:${day}:${symbols.join(",")}`;
    const cached = symbologyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.map;

    const startDay = new Date(Date.parse(onIso) - SYMBOLOGY_LOOKBACK_DAYS * 24 * 60 * 60_000)
      .toISOString()
      .slice(0, 10);

    const payload = await this.postJson<{
      result?: Record<string, Array<{ s?: string }>>;
    }>("symbology.resolve", {
      dataset: this.equitiesDataset,
      symbols: symbols.join(","),
      stype_in: DATABENTO_CONFIG.stypeIn,
      stype_out: "instrument_id",
      start_date: startDay,
      end_date: day,
    });

    const map = new Map<number, string>();
    for (const [symbol, mappings] of Object.entries(payload.result ?? {})) {
      for (const m of mappings ?? []) {
        const id = Number(m?.s);
        if (Number.isFinite(id)) map.set(id, symbol.toUpperCase());
      }
    }
    symbologyCache.set(cacheKey, { map, expiresAt: Date.now() + SYMBOLOGY_CACHE_MS });
    return map;
  }

  // ── Fetch + map ────────────────────────────────────────────────────────────

  /**
   * Databento historical timeseries request (JSON lines) with timeout + one
   * retry. The key travels only in the Authorization header. Errors are
   * sanitized before they ever reach a log.
   */
  /** Authenticated GET returning JSON (metadata endpoints reject POST). */
  private async getJson<T>(path: string, params: Record<string, string>): Promise<T> {
    assertProviderCallsAllowed("Databento");
    const url = `${this.baseUrl}/${path}?${new URLSearchParams(params)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        // Losing the job's lease cancels the request in flight.
        signal: leaseAwareSignal(controller.signal),
        headers: { Authorization: this.authHeader() },
      });
      if (!res.ok) {
        throw new Error(
          `Databento ${path} failed: ${res.status} ${sanitizeBody(await safeText(res))}`,
        );
      }
      return (await res.json()) as T;
    } catch (err) {
      assertJobLeaseHeld();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Authenticated form POST returning JSON (symbology.resolve). */
  private async postJson<T>(path: string, params: Record<string, string>): Promise<T> {
    assertProviderCallsAllowed("Databento");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.baseUrl}/${path}`, {
        method: "POST",
        // Losing the job's lease cancels the request in flight.
        signal: leaseAwareSignal(controller.signal),
        headers: {
          Authorization: this.authHeader(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(params),
      });
      if (!res.ok) {
        throw new Error(
          `Databento ${path} failed: ${res.status} ${sanitizeBody(await safeText(res))}`,
        );
      }
      return (await res.json()) as T;
    } catch (err) {
      assertJobLeaseHeld();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** HTTP Basic with the API key as the username. Never logged. */
  private authHeader(): string {
    return `Basic ${Buffer.from(`${this.apiKey}:`).toString("base64")}`;
  }

  /**
   * Every billable timeseries request, LOGGED (market_provider_events): which
   * dataset/schema/window, how many symbols and records, how long, and the
   * outcome. Best-effort — a logging failure never fails the request. This is
   * the usage basis for the separate Databento budget; USD per request is not
   * returned by get_range (metadata.get_cost would give it, unvalidated here).
   */
  private async request(query: {
    dataset: string;
    symbols: string;
    schema: string;
    start: string;
    end: string;
    stypeOut?: string;
  }): Promise<DbRecord[]> {
    const started = Date.now();
    const meta = {
      dataset: query.dataset,
      schema: query.schema,
      start: query.start,
      end: query.end,
      symbols: query.symbols.split(",").filter(Boolean).length,
    };
    try {
      const records = await this.requestUnlogged(query);
      void logMarketProviderEvent("ok", { ...meta, records: records.length, durationMs: Date.now() - started });
      return records;
    } catch (err) {
      void logMarketProviderEvent(
        "error",
        { ...meta, durationMs: Date.now() - started },
        err instanceof Error ? err.message.slice(0, 300) : String(err),
      );
      throw err;
    }
  }

  private async requestUnlogged(query: {
    dataset: string;
    symbols: string;
    schema: string;
    start: string;
    end: string;
    /** Override the output symbology (delayed bars need raw_symbol back). */
    stypeOut?: string;
  }): Promise<DbRecord[]> {
    // Hard process boundary: only the ingestion worker may reach Databento.
    // An API-role process serves market_quotes_latest / market_movers_snapshots.
    assertProviderCallsAllowed("Databento");

    // baseUrl already includes the /v0 API version segment (see DATABENTO_CONFIG).
    const url = `${this.baseUrl}/timeseries.get_range`;
    const body = new URLSearchParams({
      dataset: query.dataset,
      symbols: query.symbols,
      schema: query.schema,
      start: query.start,
      end: query.end,
      stype_in: DATABENTO_CONFIG.stypeIn,
      stype_out: query.stypeOut ?? DATABENTO_CONFIG.stypeOut,
      encoding: "json",
    });

    // ONE retry, with jitter. timeseries.get_range is a read sent as a form
    // POST, so repeating it is idempotent; only transient failures (429, 5xx,
    // timeout, network) qualify — a 4xx describes our request and would fail
    // identically while costing another round trip.
    //
    // LEASE FENCE: the retry re-checks the job's lease, the request carries the
    // lease signal (losing it cancels the request in flight) and the backoff
    // ends as soon as it is lost — a run that lost its lease never retries into
    // a request the new holder makes too (lib/leaseFence.ts).
    let lastErr: unknown;
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      assertJobLeaseHeld();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: "POST",
          signal: leaseAwareSignal(controller.signal),
          headers: {
            Authorization: this.authHeader(),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body,
        });
        if (!res.ok) {
          if ((res.status === 429 || res.status >= 500) && attempt === 0) {
            lastErr = new Error(`Databento ${res.status}`);
            await sleepUnderLease(retryDelayMs(attempt));
            continue;
          }
          // Include the upstream explanation: a 422 usually means the requested
          // range/schema is outside what the dataset offers, and without the body
          // that is undiagnosable. The body never contains the API key.
          throw new DatabentoHttpError(
            `Databento request failed: ${res.status} ${sanitizeBody(await safeText(res))} ` +
              `[dataset=${query.dataset} schema=${query.schema} start=${query.start} end=${query.end}]`,
          );
        }
        const text = await res.text();
        return parseJsonLines(text);
      } catch (err) {
        // A lost lease is final: a request it cancelled is not a timeout to
        // retry, and a backoff it cut short is not a failure.
        assertJobLeaseHeld();
        // Classified above: never retried here.
        if (err instanceof DatabentoHttpError) throw err;
        lastErr = err;
        if (attempt === 0) {
          await sleepUnderLease(retryDelayMs(attempt));
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("Databento request failed");
  }
}

/** Live streaming boundary — see class docs. Not wired into the request path. */
export const liveStreamTODO =
  "Databento live streaming (DATABENTO_CONFIG.liveEnabled) requires a persistent DBN/zstd TCP client and a separate ingestion process; wire it as a background service, not an Express handler.";

/**
 * The coverage key the market worker records candles of `tf` under, so the
 * API can compute gaps from the same rows without calling the provider.
 */
export function databentoCandleCoverageKey(tf: CandleTimeframe): CoverageKey {
  return {
    provider: "databento",
    dataset: DATABENTO_CONFIG.equitiesDataset,
    schema: ohlcvSchema(tf),
    interval: storageInterval(tf),
  };
}

function ohlcvSchema(tf: CandleTimeframe): string {
  switch (tf) {
    case "1m":
      return "ohlcv-1m";
    case "5m":
      return "ohlcv-1m"; // rolled up from stored minutes (aggregateMinuteBars)
    case "15m":
      return "ohlcv-1m";
    case "1h":
      return "ohlcv-1h";
    case "1d":
    default:
      return "ohlcv-1d";
  }
}

/**
 * Normalize one raw record into a bar. Returns null when the record cannot be
 * attributed to a symbol or carries no usable timestamp — a half-read bar is
 * worse than a missing one.
 */
function toDelayedBar(r: DbRecord, symbolById?: Map<number, string>): DelayedBar | null {
  // Verified against the live API: OHLCV records nest their header, e.g.
  // {"hd":{"ts_event":"1784916000000000000","instrument_id":11667},"open":"209700000000",…}
  // Top-level fields are also accepted in case an account/gateway flattens them.
  const hd = (r.hd ?? {}) as DbRecord;

  let symbol = String(r.symbol ?? r.raw_symbol ?? "").toUpperCase();
  if (!symbol && symbolById) {
    const id = num(hd.instrument_id ?? r.instrument_id);
    if (id !== null) symbol = symbolById.get(id) ?? "";
  }
  if (!symbol) return null;

  const observedAt = tsToIso(
    hd.ts_event ?? r.ts_event ?? r.timestamp ?? hd.ts_recv ?? r.ts_recv,
  );
  if (!observedAt) return null;
  return {
    symbol,
    open: price(r.open),
    high: price(r.high),
    low: price(r.low),
    close: price(r.close),
    volume: num(r.volume) ?? num(r.size),
    observedAt,
  };
}

function guessAssetType(symbol: string): AssetType {
  if (["SPY", "QQQ", "IWM", "DIA"].includes(symbol)) return "etf";
  return "equity";
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

/** Trim an upstream error body and strip anything credential-shaped. */
function sanitizeBody(body: string): string {
  return body
    .replace(/\s+/g, " ")
    .replace(/(db-[A-Za-z0-9]+|Bearer\s+\S+|Basic\s+\S+)/gi, "***")
    .slice(0, 300)
    .trim();
}

function parseJsonLines(text: string): DbRecord[] {
  const out: DbRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as DbRecord);
    } catch {
      // Skip malformed lines rather than failing the whole batch.
    }
  }
  return out;
}

export const databentoMarketDataProvider = new DatabentoMarketDataProvider();

/** One usage row per Databento timeseries request. Never throws. */
async function logMarketProviderEvent(
  status: "ok" | "error",
  metadata: Record<string, string | number>,
  message?: string,
): Promise<void> {
  try {
    await prisma.marketProviderEvents.create({
      data: {
        provider: "databento",
        eventType: "timeseries.get_range",
        status,
        ...(message ? { message } : {}),
        metadata,
      },
    });
  } catch {
    // Usage logging is diagnostic; the request outcome stands on its own.
  }
}
