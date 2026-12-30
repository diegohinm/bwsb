import "../../__tests__/providerRetryEnv.js";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  DatabentoMarketDataProvider,
  __resetDatabentoCachesForTests,
} from "../providers/databentoMarketData.provider.js";
import {
  aggregateMinuteBars,
  eligibleSpan,
  memoryCoverageStore,
  mergeSpans,
  subtractSpans,
} from "../marketCoverage.js";

/**
 * PERSISTENT COVERAGE replaces the six-hour in-process memo as the protection
 * against buying the same Databento data twice (23 of 26 paid runs measured
 * 2026-12-23..30 re-bought a window already bought).
 *
 * fetch is stubbed (providerRetryEnv: fake key, SERVICE_ROLE=worker): nothing
 * leaves the process. The stub behaves like Databento as documented and
 * observed on 2026-12-30: `ts_event` is the bar's START, get_range's `start`
 * is inclusive and `end` exclusive, a minute without trades has no bar, and
 * an `end` past the published range is a 422 data_end_after_available_end.
 * Only timeseries.get_range is paid; metadata and symbology are free.
 */

const realFetch = globalThis.fetch;
const NS = (ms: number) => String(BigInt(ms) * 1_000_000n);
const IDS: Record<string, number> = { SPY: 1, NVDA: 2, AMD: 3, XYZ: 4 };
const MIN = 60_000;
const DAY = 86_400_000;

let available = "2026-12-23T05:00:00.000000000Z";
let availableDaily = "2026-12-23T00:00:00.000000000Z";
let paid: Array<{ schema: string; symbols: string; start: string; end: string }> = [];
let failNextPaid: number | null = null;

/** Deterministic close for a symbol at a bar start. */
const closeAt = (symbol: string, ms: number) => IDS[symbol]! * 100 + Math.round(((ms / MIN) % 1440)) / 100;

/** Bars exist from 09:00Z to 01:00Z the next day (pre-market → after hours), weekdays only. XYZ never trades. */
function tradedAt(symbol: string, ms: number): boolean {
  if (symbol === "XYZ") return false;
  const d = new Date(ms);
  const shifted = new Date(ms - 9 * 3_600_000); // 09:00Z..01:00Z(+1) maps to 00:00..16:00 of the shifted day
  const wd = shifted.getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return shifted.getUTCHours() < 16 && d.getUTCSeconds() === 0;
}

function bar(symbol: string, ms: number, schema: string) {
  return JSON.stringify({
    hd: { ts_event: NS(ms), instrument_id: IDS[symbol] },
    open: closeAt(symbol, ms), high: closeAt(symbol, ms), low: closeAt(symbol, ms),
    close: schema === "ohlcv-1d" ? IDS[symbol]! * 100 : closeAt(symbol, ms), volume: 100,
  });
}

beforeEach(() => {
  __resetDatabentoCachesForTests();
  available = "2026-12-23T05:00:00.000000000Z";
  availableDaily = "2026-12-23T00:00:00.000000000Z";
  paid = [];
  failNextPaid = null;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("metadata.get_dataset_range")) {
      return new Response(JSON.stringify({
        start: "2023-03-28T00:00:00.000000000Z",
        end: available,
        schema: { "ohlcv-1m": { end: available }, "ohlcv-1d": { end: availableDaily } },
      }), { status: 200 });
    }
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (url.includes("symbology.resolve")) {
      const result = Object.fromEntries(
        (body.get("symbols") ?? "").split(",").map((s) => [s, [{ s: String(IDS[s]) }]]),
      );
      return new Response(JSON.stringify({ result }), { status: 200 });
    }
    // timeseries.get_range — the paid call.
    const schema = body.get("schema") ?? "";
    const symbols = (body.get("symbols") ?? "").split(",");
    const start = Date.parse(body.get("start") ?? "");
    const end = Date.parse(body.get("end") ?? "");
    paid.push({ schema, symbols: symbols.join(","), start: new Date(start).toISOString(), end: new Date(end).toISOString() });
    if (failNextPaid !== null) {
      const status = failNextPaid;
      failNextPaid = null;
      return new Response('{"detail":{"case":"account_insufficient_funds"}}', { status });
    }
    const limit = Date.parse((schema === "ohlcv-1d" ? availableDaily : available).replace(/(\.\d{3})\d+Z$/, "$1Z"));
    if (end > limit) {
      return new Response('{"detail":{"case":"data_end_after_available_end"}}', { status: 422 });
    }
    const step = schema === "ohlcv-1d" ? DAY : MIN;
    const lines: string[] = [];
    for (const s of symbols) {
      for (let t = Math.ceil(start / step) * step; t < end; t += step) {
        if (schema === "ohlcv-1d" ? s !== "XYZ" : tradedAt(s, t)) lines.push(bar(s, t, schema));
      }
    }
    return new Response(lines.join("\n"), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** After the 12-22 session was published (EQUS.MINI ohlcv-1m end 12-23 05:00Z). */
const CUTOFF = "2026-12-23T12:00:00.000Z";

describe("interval arithmetic", () => {
  it("subtracts covered spans and merges touching ones", () => {
    assert.deepEqual(mergeSpans([{ start: 5, end: 7 }, { start: 0, end: 5 }, { start: 9, end: 10 }]), [
      { start: 0, end: 7 },
      { start: 9, end: 10 },
    ]);
    assert.deepEqual(subtractSpans({ start: 0, end: 10 }, [{ start: 2, end: 4 }, { start: 3, end: 6 }]), [
      { start: 0, end: 2 },
      { start: 6, end: 10 },
    ]);
    assert.deepEqual(subtractSpans({ start: 0, end: 10 }, [{ start: 0, end: 10 }]), []);
  });

  it("never makes an unpublished or partial bar eligible", () => {
    // Published through 05:00Z; daily bars floor to the UTC day.
    assert.deepEqual(eligibleSpan({ start: 0, end: 10 * DAY }, 3 * DAY + 5 * 3_600_000, DAY), { start: 0, end: 3 * DAY });
    assert.equal(eligibleSpan({ start: 4 * DAY, end: 5 * DAY }, 3 * DAY, DAY), null);
  });
});

describe("Databento acquisition is coverage-based and persistent", () => {
  it("never buys a covered window again, including after a worker restart", async () => {
    const store = memoryCoverageStore();
    const first = await new DatabentoMarketDataProvider(store).getDelayedBars({ symbols: ["SPY", "NVDA"], cutoffIso: CUTOFF });
    const bought = paid.length;
    assert.ok(bought >= 1);
    assert.equal(first.windowEnd, "2026-12-22T21:00:00.000Z");

    for (let i = 0; i < 5; i += 1) {
      __resetDatabentoCachesForTests(); // free caches lost, as on a restart
      const again = await new DatabentoMarketDataProvider(store).getDelayedBars({ symbols: ["SPY", "NVDA"], cutoffIso: CUTOFF });
      assert.equal(again.providerRequests, 0);
      assert.equal(again.recordsFetched, 0);
      assert.equal(again.symbolsFromMemory, 2);
      assert.deepEqual(again.latestBySymbol.get("NVDA"), first.latestBySymbol.get("NVDA"));
      assert.equal(again.previousCloseBySymbol?.get("SPY"), first.previousCloseBySymbol?.get("SPY"));
    }
    assert.equal(paid.length, bought, "zero paid requests after the first acquisition");
  });

  it("buys only the missing interval when part of the range is covered", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T16:00:00Z" });
    assert.equal(paid.length, 1);
    const second = await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T18:00:00Z" });
    assert.equal(paid.length, 2);
    assert.equal(second.requests, 1);
    assert.equal(paid[1]!.start, "2026-12-22T16:00:00.000Z");
    assert.equal(paid[1]!.end, "2026-12-22T18:00:00.000Z");
    const candles = await provider.getCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T18:00:00Z" });
    assert.equal(paid.length, 2);
    assert.equal(candles.length, 210);
  });

  it("overlapping concurrent acquisitions buy the data once", async () => {
    const store = memoryCoverageStore();
    const a = new DatabentoMarketDataProvider(store);
    const b = new DatabentoMarketDataProvider(store);
    const [x, y] = await Promise.all([
      a.getDelayedBars({ symbols: ["SPY", "NVDA"], cutoffIso: CUTOFF }),
      b.getDelayedBars({ symbols: ["NVDA", "SPY"], cutoffIso: CUTOFF }),
    ]);
    const quoteWindows = paid.filter((p) => p.end === "2026-12-22T21:00:00.000Z");
    assert.equal(quoteWindows.length, 1, JSON.stringify(paid));
    assert.equal((x.providerRequests ?? 0) + (y.providerRequests ?? 0), paid.length);
    assert.deepEqual(x.latestBySymbol.get("SPY"), y.latestBySymbol.get("SPY"));
  });

  it("records a verified empty interval and does not ask for it again", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    const first = await provider.getDelayedBars({ symbols: ["XYZ"], cutoffIso: CUTOFF });
    assert.equal(first.latestBySymbol.size, 0);
    const asked = paid.length;
    assert.equal(asked, 2, "end-of-session window, then the whole session");
    const rows = store.coverage.filter((c) => c.symbol === "XYZ");
    assert.ok(rows.length > 0 && rows.every((c) => c.status === "empty" && c.records === 0));
    const again = await provider.getDelayedBars({ symbols: ["XYZ"], cutoffIso: CUTOFF });
    assert.equal(paid.length, asked);
    assert.equal(again.providerRequests, 0);
    // A symbol never asked has no coverage at all: unverified, not empty.
    assert.equal(store.coverage.filter((c) => c.symbol === "AMD").length, 0);
  });

  it("a covered interval with gaps between bars is not re-bought for the missing minutes", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    // 01:00Z..09:00Z has no trades in the stub: the interval is covered with gaps.
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T00:00:00Z", to: "2026-12-22T12:00:00Z" });
    assert.equal(paid.length, 1);
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T02:00:00Z", to: "2026-12-22T08:00:00Z" });
    assert.equal(paid.length, 1);
  });

  it("a failed write leaves no coverage, so the data is bought again rather than lost", async () => {
    let fail = true;
    const store = memoryCoverageStore({ failCommit: () => fail });
    const provider = new DatabentoMarketDataProvider(store);
    await assert.rejects(
      provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T15:00:00Z" }),
      /simulated persistence failure/,
    );
    assert.equal(store.coverage.length, 0);
    assert.equal(store.candles.size, 0);
    fail = false;
    const retry = await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T15:00:00Z" });
    assert.equal(retry.requests, 1);
    assert.equal(store.coverage.length, 1);
    assert.equal(store.candles.size, 30);
  });

  it("a failed provider request leaves no coverage", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    failNextPaid = 402;
    await assert.rejects(
      provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T15:00:00Z" }),
      /402/,
    );
    assert.equal(store.coverage.length, 0);
  });

  it("clamps a candle request to the published end instead of earning a 422", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    const result = await provider.acquireCandles({ symbol: "NVDA", timeframe: "1d", from: "2026-12-01T00:00:00Z", to: "2026-12-31T00:00:00Z" });
    assert.equal(result.requests, 1);
    assert.equal(paid[0]!.end, "2026-12-23T00:00:00.000Z");
    const again = await provider.acquireCandles({ symbol: "NVDA", timeframe: "1d", from: "2026-12-01T00:00:00Z", to: "2026-12-31T00:00:00Z" });
    assert.equal(again.requests, 0);
  });

  it("a provider correction re-buys only the invalidated interval, once", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    assert.equal(paid.length, 1);
    const key = { provider: "databento", dataset: "EQUS.MINI", schema: "ohlcv-1m", interval: "1m" as const };
    assert.equal(store.invalidate(key, "SPY", { start: Date.parse("2026-12-22T14:30:00Z"), end: Date.parse("2026-12-22T21:00:00Z") }), 1);
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    assert.equal(paid.length, 2);
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    assert.equal(paid.length, 2);
  });
});

describe("one purchase per minute, whichever interval asks", () => {
  it("rolls minutes up into aligned bars: first open, last close, extremes, summed volume", () => {
    const at = (iso: string, o: number, h: number, l: number, c: number, v: number | null) =>
      ({ timestamp: new Date(iso), open: o, high: h, low: l, close: c, volume: v });
    const out = aggregateMinuteBars([
      at("2026-12-22T14:30:00Z", 10, 11, 9, 10.5, 100),
      at("2026-12-22T14:31:00Z", 10.5, 12, 10, 11, 50),
      // 14:32 and 14:33 had no trades: no bar, and no invented one.
      at("2026-12-22T14:34:00Z", 11, 11.2, 8.5, 9, null),
      at("2026-12-22T14:35:00Z", 9, 9.5, 9, 9.2, 10),
    ], 5);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { timestamp: new Date("2026-12-22T14:30:00Z"), open: 10, high: 12, low: 8.5, close: 9, volume: 150 });
    assert.equal(out[1]!.timestamp.toISOString(), "2026-12-22T14:35:00.000Z");
    // 09:30 ET opens a 15-minute bucket in EST (14:30Z) and in EDT (13:30Z).
    assert.equal(aggregateMinuteBars([at("2026-07-15T13:30:00Z", 1, 1, 1, 1, 1)], 15)[0]!.timestamp.toISOString(), "2026-07-15T13:30:00.000Z");
  });

  it("5m and 15m charts reuse the minutes a 1m chart or the quote path bought", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    const range = { symbol: "SPY", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" };
    await provider.acquireCandles({ ...range, timeframe: "1m" });
    assert.equal(paid.length, 1);
    assert.equal((await provider.acquireCandles({ ...range, timeframe: "5m" })).requests, 0);
    assert.equal((await provider.acquireCandles({ ...range, timeframe: "15m" })).requests, 0);
    assert.equal(paid.length, 1, "identical minutes were bought again for another interval label");

    const five = await provider.getCandles({ ...range, timeframe: "5m" });
    assert.equal(paid.length, 1);
    assert.equal(five.length, 78); // 390 regular minutes / 5
    assert.equal(five[0]!.timestamp, "2026-12-22T14:30:00.000Z");
    assert.equal(five[0]!.open, closeAt("SPY", Date.parse("2026-12-22T14:30:00Z")));
    assert.equal(five[0]!.close, closeAt("SPY", Date.parse("2026-12-22T14:34:00Z")));
    assert.equal(five[0]!.volume, 500);
    assert.equal((await provider.getCandles({ ...range, timeframe: "15m" })).length, 26);
  });

  it("and the other way round: a 15m chart buys minutes a later 1m chart does not buy again", async () => {
    const store = memoryCoverageStore();
    const provider = new DatabentoMarketDataProvider(store);
    const range = { symbol: "NVDA", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" };
    await provider.acquireCandles({ ...range, timeframe: "15m" });
    assert.equal(paid.length, 1);
    assert.equal(paid[0]!.schema, "ohlcv-1m");
    assert.equal((await provider.acquireCandles({ ...range, timeframe: "1m" })).requests, 0);
    assert.equal(paid.length, 1);
  });
});

describe("the final regular-session minute", () => {
  it("keeps the 15:59 bar and stops at the 16:00 bell (end is exclusive)", async () => {
    const r = await new DatabentoMarketDataProvider(memoryCoverageStore()).getDelayedBars({ symbols: ["SPY"], cutoffIso: CUTOFF });
    assert.equal(paid[0]!.end, "2026-12-22T21:00:00.000Z");
    assert.equal(r.latestBySymbol.get("SPY")?.observedAt, "2026-12-22T20:59:00.000Z");
    assert.equal(r.closeBasis, "last_regular_1m_bar");
    assert.equal(r.sessionFinalSymbols, 1);
  });

  it("on an early close (Dec 24, 13:00 ET) the last bar is 12:59 ET", async () => {
    available = "2026-12-25T05:00:00.000000000Z";
    availableDaily = "2026-12-25T00:00:00.000000000Z";
    const r = await new DatabentoMarketDataProvider(memoryCoverageStore()).getDelayedBars({ symbols: ["SPY"], cutoffIso: "2026-12-25T12:00:00.000Z" });
    assert.equal(r.windowEnd, "2026-12-24T18:00:00.000Z");
    assert.equal(r.latestBySymbol.get("SPY")?.observedAt, "2026-12-24T17:59:00.000Z");
  });

  it("under daylight saving time (EDT) the bell is 20:00Z and the last bar 19:59Z", async () => {
    available = "2026-07-15T05:00:00.000000000Z";
    availableDaily = "2026-07-15T00:00:00.000000000Z";
    const r = await new DatabentoMarketDataProvider(memoryCoverageStore()).getDelayedBars({ symbols: ["SPY"], cutoffIso: "2026-07-15T12:00:00.000Z" });
    assert.equal(r.windowEnd, "2026-07-14T20:00:00.000Z");
    assert.equal(r.latestBySymbol.get("SPY")?.observedAt, "2026-07-14T19:59:00.000Z");
  });

  it("waits for publication: no request for an unpublished session, one when it appears", async () => {
    const store = memoryCoverageStore();
    // 12-23 is trading, but EQUS.MINI has published only through 12-23 05:00Z.
    const during = await new DatabentoMarketDataProvider(store).getDelayedBars({ symbols: ["SPY"], cutoffIso: "2026-12-23T20:30:00.000Z" });
    assert.equal(during.windowEnd, "2026-12-22T21:00:00.000Z");
    const afterFirst = paid.length;
    for (let i = 0; i < 3; i += 1) {
      __resetDatabentoCachesForTests();
      await new DatabentoMarketDataProvider(store).getDelayedBars({ symbols: ["SPY"], cutoffIso: "2026-12-23T21:30:00.000Z" });
    }
    assert.equal(paid.length, afterFirst, "the same unavailable interval is not requested again");
    assert.ok(paid.every((p) => Date.parse(p.end) <= Date.parse("2026-12-23T05:00:00Z")));

    available = "2026-12-24T05:00:00.000000000Z";
    __resetDatabentoCachesForTests();
    const published = await new DatabentoMarketDataProvider(store).getDelayedBars({ symbols: ["SPY"], cutoffIso: "2026-12-24T06:00:00.000Z" });
    assert.equal(published.windowEnd, "2026-12-23T21:00:00.000Z");
    assert.equal(published.latestBySymbol.get("SPY")?.observedAt, "2026-12-23T20:59:00.000Z");
    // Previous close (12-22's 15:59 bar) was bought the day before: only the new session is requested.
    assert.equal(published.providerRequests, 1);
    assert.equal(published.previousCloseBySymbol?.get("SPY"), closeAt("SPY", Date.parse("2026-12-22T20:59:00Z")));
  });

  it("compares like with like: previous close is the previous session's last regular 1m bar", async () => {
    const r = await new DatabentoMarketDataProvider(memoryCoverageStore()).getDelayedBars({ symbols: ["NVDA"], cutoffIso: CUTOFF });
    // Session 12-22 (Mon); the previous session is Fri 12-18, last bar 20:59Z.
    assert.equal(r.previousCloseBySymbol?.get("NVDA"), closeAt("NVDA", Date.parse("2026-12-18T20:59:00Z")));
    assert.ok(paid.every((p) => p.schema === "ohlcv-1m"), "no UTC-day ohlcv-1d close is used");
  });
});
