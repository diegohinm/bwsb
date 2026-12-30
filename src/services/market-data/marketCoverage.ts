import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { acquireJobLease, releaseJobLease } from "../../repositories/jobLeases.repository.js";
import { saveCandles, type CandleUpsert } from "./candleCache.service.js";
import type { CandleTimeframe } from "./marketData.types.js";

/**
 * PERSISTENT COVERAGE-BASED MARKET DATA ACQUISITION.
 *
 * WHY. Measured 2026-12-23..30: of 26 scheduled runs that reached Databento
 * after the in-process paid-result memo shipped, 23 bought a window already
 * bought. The provider only trusted get_dataset_range's daily (T+1) boundary,
 * so the request window end stayed fixed for about 24 h (the live intraday
 * edge, found 2026-12-30, is now probed too — see the provider's
 * datasetAvailableEnd); the memo expired every 6 h and on every restart, and
 * each expiry re-bought the identical window. The candle path was worse: it
 * never clamped its end to the dataset's published range, so every CANDLES
 * job asked for data past it, got a 422, and was recorded as done.
 *
 * WHAT. Before any paid request, the worker computes, per canonical instrument
 * (dataset + raw_symbol, upper case) and schema, which part of the requested
 * half-open interval is NOT already covered by `market_data_coverage`, clamps
 * it to what the provider has published, and requests only that. The bars and
 * the coverage they prove are written in ONE transaction, so:
 *
 *   - a covered interval costs zero requests, after any restart;
 *   - a failed download or a failed write leaves no coverage behind;
 *   - a symbol the provider answered with no bars is recorded as a VERIFIED
 *     empty interval and is not asked again; an interval never asked stays
 *     unverified. A missing bar is never read as missing coverage.
 *
 * Concurrent acquisitions for the same provider/dataset/schema are serialized
 * by a `job_leases` lease (pooler-safe; see jobLeases.repository). The holder
 * recomputes the missing intervals AFTER taking it, so a second worker that
 * waited finds the first one's coverage and buys nothing.
 *
 * Corrections: `invalidateCoverage` (operator-only, via the market:coverage
 * script) marks rows `invalidated`; the next acquisition re-buys exactly those
 * intervals once and overwrites the stored bars (market_candles upserts).
 */

/** Half-open [start, end), epoch milliseconds. */
export type Span = { start: number; end: number };

export type CoverageKey = {
  provider: string;
  dataset: string;
  /** Provider schema, e.g. ohlcv-1m. */
  schema: string;
  /** market_candles.interval the bars are stored under. */
  interval: CandleTimeframe;
};

export type CoverageStatus = "covered" | "empty";

export type CoverageWrite = {
  symbol: string;
  span: Span;
  status: CoverageStatus;
  records: number;
  publishedThrough: Date | null;
};

export type StoredBar = {
  symbol: string;
  timestamp: Date;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
};

/** Bar width per provider schema; also the alignment of an eligible end. */
export const SCHEMA_BAR_MS: Readonly<Record<string, number>> = {
  "ohlcv-1s": 1_000,
  "ohlcv-1m": 60_000,
  "ohlcv-1h": 3_600_000,
  "ohlcv-1d": 86_400_000,
};

/**
 * Intervals served from the stored 1-MINUTE bars rather than bought on their
 * own: minutes per output bar. A 5m or 15m chart, a 1m chart and the delayed
 * quote all read the same minutes, so they share one coverage key and one
 * purchase (before this, each label bought the identical 1-minute bars again).
 */
export const MINUTE_DERIVED_INTERVALS: Readonly<Partial<Record<CandleTimeframe, number>>> = { "5m": 5, "15m": 15 };

/** The interval whose bars and coverage back `interval`. */
export function storageInterval(interval: CandleTimeframe): CandleTimeframe {
  return MINUTE_DERIVED_INTERVALS[interval] ? "1m" : interval;
}

type OhlcvBar = {
  timestamp: Date;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
};

/**
 * Ascending 1-minute bars rolled up into `minutes`-wide bars, aligned to UTC
 * multiples of the width (09:30 ET is a multiple of 5 and of 15 minutes in EST
 * and EDT alike). Open is the first minute's, close the last's, high and low
 * the extremes, volume the sum. A bucket holds the minutes that traded: a
 * minute with no trades has no bar, exactly as the provider's own roll-up.
 * Every other field is the first minute's.
 */
export function aggregateMinuteBars<T extends OhlcvBar>(bars: readonly T[], minutes: number): T[] {
  const width = minutes * 60_000;
  const out: T[] = [];
  let bucket: number | null = null;
  let acc: T | null = null;
  const values = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null && Number.isFinite(x));
  for (const bar of bars) {
    const start = Math.floor(bar.timestamp.getTime() / width) * width;
    if (acc && start === bucket) {
      const highs = values([acc.high, bar.high]);
      const lows = values([acc.low, bar.low]);
      acc.high = highs.length ? Math.max(...highs) : null;
      acc.low = lows.length ? Math.min(...lows) : null;
      if (bar.close !== null) acc.close = bar.close;
      if (acc.open === null) acc.open = bar.open;
      acc.volume = acc.volume === null ? bar.volume : bar.volume === null ? acc.volume : acc.volume + bar.volume;
      continue;
    }
    if (acc) out.push(acc);
    bucket = start;
    acc = { ...bar, timestamp: new Date(start) };
  }
  if (acc) out.push(acc);
  return out;
}

// ── interval arithmetic (pure) ───────────────────────────────────────────────

/** Sorted, with overlapping and touching spans merged. Empty spans dropped. */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** The parts of `target` that no span in `covered` contains. */
export function subtractSpans(target: Span, covered: readonly Span[]): Span[] {
  if (target.end <= target.start) return [];
  const out: Span[] = [];
  let cursor = target.start;
  for (const c of mergeSpans(covered)) {
    if (c.end <= cursor) continue;
    if (c.start >= target.end) break;
    if (c.start > cursor) out.push({ start: cursor, end: Math.min(c.start, target.end) });
    cursor = Math.max(cursor, c.end);
    if (cursor >= target.end) break;
  }
  if (cursor < target.end) out.push({ start: cursor, end: target.end });
  return out;
}

/**
 * The part of `span` the provider can serve as FINAL bars: ending at or before
 * `publishedThrough`, floored to a whole bar so a bar still being published is
 * never recorded as covered. Null when nothing is eligible.
 */
export function eligibleSpan(span: Span, publishedThroughMs: number | null, barMs: number): Span | null {
  const ceiling = publishedThroughMs ?? span.end;
  const end = Math.floor(Math.min(span.end, ceiling) / barMs) * barMs;
  const start = Math.floor(span.start / barMs) * barMs;
  return end > start ? { start, end } : null;
}

// ── store ────────────────────────────────────────────────────────────────────

export interface MarketCoverageStore {
  /** Non-invalidated coverage overlapping `span`, per symbol (absent = none). */
  coveredSpans(key: CoverageKey, symbols: readonly string[], span: Span): Promise<Map<string, Span[]>>;
  /** Persist bars and the coverage they prove: all or nothing. */
  commit(key: CoverageKey, bars: CandleUpsert[], coverage: CoverageWrite[]): Promise<void>;
  /** Stored bars in [span.start, span.end), oldest first, per symbol. */
  bars(interval: string, symbols: readonly string[], span: Span): Promise<Map<string, StoredBar[]>>;
  /** Run `fn` holding the acquisition lock `name`, waiting up to `waitMs`. */
  withLock<T>(name: string, waitMs: number, fn: () => Promise<T>): Promise<T>;
}

export class MarketAcquisitionBusyError extends Error {
  constructor(name: string, waitedMs: number) {
    super(`market data acquisition "${name}" is held by another worker (waited ${waitedMs} ms)`);
    this.name = "MarketAcquisitionBusyError";
  }
}

const LOCK_TTL_MS = 5 * 60_000;
const LOCK_POLL_MS = 250;
const OWNER = `${hostname()}:${process.pid}`;

/**
 * Bars with no coverage row at all for (symbol, interval) predate coverage
 * tracking; their stored span [first, last) counts as covered so the cutover
 * never re-buys them. Production had 0 market_candles rows on 2026-12-30, so
 * this only matters for local and test databases.
 */
async function legacySpans(interval: string, symbols: readonly string[], span: Span): Promise<Map<string, Span>> {
  if (symbols.length === 0) return new Map();
  const rows = await prisma.$queryRaw<{ ticker: string; first: Date; last: Date }[]>(Prisma.sql`
    SELECT c.ticker, min(c."timestamp") AS first, max(c."timestamp") AS last
      FROM market_candles c
     WHERE c.interval = ${interval}
       AND c.ticker IN (${Prisma.join([...symbols])})
       AND c."timestamp" >= ${new Date(span.start)} AND c."timestamp" < ${new Date(span.end)}
       AND NOT EXISTS (
             SELECT 1 FROM market_data_coverage m
              WHERE m.symbol = c.ticker AND m.interval = c.interval)
     GROUP BY c.ticker`);
  return new Map(rows.map((r) => [r.ticker, { start: r.first.getTime(), end: r.last.getTime() }]));
}

export const prismaCoverageStore: MarketCoverageStore = {
  async coveredSpans(key, symbols, span) {
    const out = new Map<string, Span[]>();
    if (symbols.length === 0) return out;
    const rows = await prisma.marketDataCoverage.findMany({
      where: {
        provider: key.provider,
        dataset: key.dataset,
        dataSchema: key.schema,
        interval: key.interval,
        symbol: { in: [...symbols] },
        status: { in: ["covered", "empty"] },
        rangeEnd: { gt: new Date(span.start) },
        rangeStart: { lt: new Date(span.end) },
      },
      select: { symbol: true, rangeStart: true, rangeEnd: true },
    });
    for (const r of rows) {
      const list = out.get(r.symbol) ?? [];
      list.push({ start: r.rangeStart.getTime(), end: r.rangeEnd.getTime() });
      out.set(r.symbol, list);
    }
    for (const [symbol, legacy] of await legacySpans(key.interval, symbols, span)) {
      out.set(symbol, [...(out.get(symbol) ?? []), legacy]);
    }
    return out;
  },

  async commit(key, bars, coverage) {
    await prisma.$transaction(async (tx) => {
      if (bars.length > 0) await saveCandles(bars, tx);
      if (coverage.length > 0) {
        await tx.marketDataCoverage.createMany({
          data: coverage.map((c) => ({
            provider: key.provider,
            dataset: key.dataset,
            dataSchema: key.schema,
            interval: key.interval,
            symbol: c.symbol,
            rangeStart: new Date(c.span.start),
            rangeEnd: new Date(c.span.end),
            status: c.status,
            records: c.records,
            publishedThrough: c.publishedThrough,
          })),
        });
      }
    });
  },

  async bars(interval, symbols, span) {
    const out = new Map<string, StoredBar[]>();
    if (symbols.length === 0) return out;
    const rows = await prisma.marketCandle.findMany({
      where: {
        interval,
        ticker: { in: [...symbols] },
        timestamp: { gte: new Date(span.start), lt: new Date(span.end) },
      },
      orderBy: { timestamp: "asc" },
    });
    const n = (v: Prisma.Decimal | null) => (v === null ? null : v.toNumber());
    for (const r of rows) {
      const list = out.get(r.ticker) ?? [];
      list.push({
        symbol: r.ticker,
        timestamp: r.timestamp,
        open: n(r.open),
        high: n(r.high),
        low: n(r.low),
        close: n(r.close),
        volume: n(r.volume),
      });
      out.set(r.ticker, list);
    }
    return out;
  },

  async withLock(name, waitMs, fn) {
    const owner = `${OWNER}:${randomUUID()}`;
    const started = Date.now();
    while (!(await acquireJobLease(name, owner, LOCK_TTL_MS))) {
      if (Date.now() - started >= waitMs) throw new MarketAcquisitionBusyError(name, Date.now() - started);
      await sleep(LOCK_POLL_MS);
    }
    try {
      return await fn();
    } finally {
      await releaseJobLease(name, owner).catch(() => undefined);
    }
  },
};

/** In-memory store for unit tests: same contract, including the lock. */
export function memoryCoverageStore(options: { failCommit?: () => boolean } = {}) {
  const coverage: Array<CoverageWrite & { key: string; invalidated?: boolean }> = [];
  const candles = new Map<string, CandleUpsert>();
  const locks = new Map<string, Promise<unknown>>();
  const k = (key: CoverageKey) => `${key.provider}|${key.dataset}|${key.schema}|${key.interval}`;
  const store: MarketCoverageStore & {
    coverage: typeof coverage;
    candles: typeof candles;
    invalidate(key: CoverageKey, symbol: string, span: Span): number;
  } = {
    coverage,
    candles,
    async coveredSpans(key, symbols, span) {
      const out = new Map<string, Span[]>();
      for (const c of coverage) {
        if (c.key !== k(key) || c.invalidated || !symbols.includes(c.symbol)) continue;
        if (c.span.end <= span.start || c.span.start >= span.end) continue;
        out.set(c.symbol, [...(out.get(c.symbol) ?? []), c.span]);
      }
      return out;
    },
    async commit(key, bars, writes) {
      if (options.failCommit?.()) throw new Error("simulated persistence failure");
      for (const b of bars) candles.set(`${b.ticker}|${b.interval}|${b.timestamp.toISOString()}`, b);
      for (const w of writes) coverage.push({ ...w, key: k(key) });
    },
    async bars(interval, symbols, span) {
      const out = new Map<string, StoredBar[]>();
      const rows = [...candles.values()]
        .filter((c) => c.interval === interval && symbols.includes(c.ticker))
        .filter((c) => c.timestamp.getTime() >= span.start && c.timestamp.getTime() < span.end)
        .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      for (const r of rows) {
        out.set(r.ticker, [
          ...(out.get(r.ticker) ?? []),
          { symbol: r.ticker, timestamp: r.timestamp, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume },
        ]);
      }
      return out;
    },
    async withLock(name, _waitMs, fn) {
      const previous = locks.get(name) ?? Promise.resolve();
      const run = previous.catch(() => undefined).then(fn);
      locks.set(name, run);
      return run;
    },
    invalidate(key, symbol, span) {
      let n = 0;
      for (const c of coverage) {
        if (c.key === k(key) && c.symbol === symbol && c.span.start < span.end && c.span.end > span.start && !c.invalidated) {
          c.invalidated = true;
          n += 1;
        }
      }
      return n;
    },
  };
  return store;
}

// ── acquisition ──────────────────────────────────────────────────────────────

export type FetchedBar = Omit<StoredBar, "timestamp"> & { timestamp: Date };

export type AcquisitionResult = {
  /** Paid provider requests made. 0 when everything was covered. */
  requests: number;
  records: number;
  /** Intervals requested from the provider, as ISO pairs. */
  fetched: { start: string; end: string; symbols: number }[];
  /** Symbols whose whole eligible span was already covered. */
  alreadyCovered: number;
  /** The span actually considered after clamping, or null when none was eligible. */
  eligible: { start: string; end: string } | null;
};

export function acquisitionLockName(key: CoverageKey): string {
  return `market-acquire:${key.provider}:${key.dataset}:${key.schema}`;
}

/**
 * Make `span` covered for every symbol, buying only what is missing.
 *
 * `fetch` is the paid request: one call per missing interval, for every symbol
 * that misses exactly that interval (symbols fetched together stay batched).
 * Each interval's bars and coverage are committed before the next is fetched,
 * so a later failure keeps what was already paid for.
 */
export async function acquireCoverage(params: {
  store: MarketCoverageStore;
  key: CoverageKey;
  symbols: readonly string[];
  span: Span;
  publishedThrough: Date | null;
  fetch: (symbols: string[], span: Span) => Promise<FetchedBar[]>;
  lockWaitMs?: number;
}): Promise<AcquisitionResult> {
  const barMs = SCHEMA_BAR_MS[params.key.schema] ?? 60_000;
  const eligible = eligibleSpan(params.span, params.publishedThrough?.getTime() ?? null, barMs);
  const symbols = [...new Set(params.symbols.map((s) => s.toUpperCase()))];
  const result: AcquisitionResult = {
    requests: 0,
    records: 0,
    fetched: [],
    alreadyCovered: 0,
    eligible: eligible ? { start: new Date(eligible.start).toISOString(), end: new Date(eligible.end).toISOString() } : null,
  };
  if (!eligible || symbols.length === 0) return result;

  return params.store.withLock(acquisitionLockName(params.key), params.lockWaitMs ?? 60_000, async () => {
    // Recomputed under the lock: a worker that waited sees the holder's coverage.
    const covered = await params.store.coveredSpans(params.key, symbols, eligible);
    const groups = new Map<string, { spans: Span[]; symbols: string[] }>();
    for (const symbol of symbols) {
      const missing = subtractSpans(eligible, covered.get(symbol) ?? []);
      if (missing.length === 0) {
        result.alreadyCovered += 1;
        continue;
      }
      const signature = missing.map((m) => `${m.start}-${m.end}`).join(",");
      const group = groups.get(signature) ?? { spans: missing, symbols: [] };
      group.symbols.push(symbol);
      groups.set(signature, group);
    }

    for (const group of groups.values()) {
      for (const span of group.spans) {
        const bars = await params.fetch(group.symbols, span);
        result.requests += 1;
        const inSpan = bars.filter(
          (b) =>
            group.symbols.includes(b.symbol) &&
            b.timestamp.getTime() >= span.start &&
            b.timestamp.getTime() < span.end,
        );
        result.records += bars.length;
        const counts = new Map<string, number>();
        for (const b of inSpan) counts.set(b.symbol, (counts.get(b.symbol) ?? 0) + 1);
        await params.store.commit(
          params.key,
          inSpan.map((b) => ({
            ticker: b.symbol,
            interval: params.key.interval,
            timestamp: b.timestamp,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
            provider: params.key.provider,
          })),
          group.symbols.map((symbol) => ({
            symbol,
            span,
            status: (counts.get(symbol) ?? 0) > 0 ? "covered" : "empty",
            records: counts.get(symbol) ?? 0,
            publishedThrough: params.publishedThrough,
          })),
        );
        result.fetched.push({
          start: new Date(span.start).toISOString(),
          end: new Date(span.end).toISOString(),
          symbols: group.symbols.length,
        });
      }
    }
    return result;
  });
}

/**
 * Operator-only correction: mark coverage overlapping [from, to) as
 * invalidated so the next acquisition re-buys it once. Rows are kept for audit.
 */
export async function invalidateCoverage(params: {
  key: CoverageKey;
  symbols?: readonly string[];
  from: Date;
  to: Date;
  reason: string;
  dryRun: boolean;
}): Promise<{ rows: number; dryRun: boolean }> {
  const where: Prisma.MarketDataCoverageWhereInput = {
    provider: params.key.provider,
    dataset: params.key.dataset,
    dataSchema: params.key.schema,
    interval: params.key.interval,
    status: { in: ["covered", "empty"] },
    rangeEnd: { gt: params.from },
    rangeStart: { lt: params.to },
    ...(params.symbols?.length ? { symbol: { in: params.symbols.map((s) => s.toUpperCase()) } } : {}),
  };
  if (params.dryRun) return { rows: await prisma.marketDataCoverage.count({ where }), dryRun: true };
  const updated = await prisma.marketDataCoverage.updateMany({
    where,
    data: { status: "invalidated", invalidatedAt: new Date(), invalidatedReason: params.reason.slice(0, 300) },
  });
  return { rows: updated.count, dryRun: false };
}
