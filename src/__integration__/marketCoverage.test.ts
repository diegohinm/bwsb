import "./requireTestDatabase.js";
// Exact row and request counts assume empty market tables: a throwaway database only.
import "./requireDisposableDatabase.js";
import "./databentoStubEnv.js";
import assert from "node:assert/strict";
import { after, beforeEach, describe, test } from "node:test";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import {
  DatabentoMarketDataProvider,
  __resetDatabentoCachesForTests,
} from "../services/market-data/providers/databentoMarketData.provider.js";
import { acquisitionLockName, invalidateCoverage, prismaCoverageStore } from "../services/market-data/marketCoverage.js";
import { missingCandleRanges, readCachedCandles } from "../services/market-data/candleCache.service.js";

/**
 * Persistent coverage against real PostgreSQL: what the in-memory unit tests
 * cannot prove. Coverage survives a "restart" (a fresh provider and empty
 * process caches), two workers racing for the same window buy it once through
 * the job_leases lock, a failed write rolls the bars back with the coverage,
 * and the API computes chart gaps from the same rows without the provider.
 *
 * fetch is stubbed; the Databento key is fake (databentoStubEnv.ts).
 */

const realFetch = globalThis.fetch;
const MIN = 60_000;
const IDS: Record<string, number> = { SPY: 1, NVDA: 2, XYZ: 4 };
let paid: { start: string; end: string; symbols: string }[] = [];
let delayMs = 0;

function stub() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("metadata.get_dataset_range")) {
      return new Response(JSON.stringify({
        end: "2026-12-23T05:00:00.000000000Z",
        schema: { "ohlcv-1m": { end: "2026-12-23T05:00:00.000000000Z" }, "ohlcv-1d": { end: "2026-12-23T00:00:00.000000000Z" } },
      }));
    }
    if (url.includes("metadata.get_record_count")) {
      // The free live-edge probe (observed 2026-12-30): same edge as the range here.
      const schema = new URL(url).searchParams.get("schema");
      const edge = schema === "ohlcv-1d" ? "2026-12-23T00:00:00.000000000Z" : "2026-12-23T05:00:00.000000000Z";
      return new Response(JSON.stringify({ detail: { case: "data_end_after_available_end", payload: { available_end: edge } } }), { status: 422 });
    }
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (url.includes("symbology.resolve")) {
      const symbols = (body.get("symbols") ?? "").split(",");
      return new Response(JSON.stringify({ result: Object.fromEntries(symbols.map((s) => [s, [{ s: String(IDS[s]) }]])) }));
    }
    const start = Date.parse(body.get("start") ?? "");
    const end = Date.parse(body.get("end") ?? "");
    const symbols = (body.get("symbols") ?? "").split(",");
    paid.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString(), symbols: symbols.join(",") });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const lines: string[] = [];
    for (const s of symbols) {
      if (s === "XYZ") continue;
      for (let t = start; t < end; t += MIN) {
        const h = new Date(t).getUTCHours();
        if (h >= 14 && h < 21) {
          lines.push(JSON.stringify({ hd: { ts_event: String(BigInt(t) * 1_000_000n), instrument_id: IDS[s] }, open: 1, high: 1, low: 1, close: IDS[s]! * 10 + (t / MIN) % 60, volume: 5 }));
        }
      }
    }
    return new Response(lines.join("\n"));
  }) as typeof fetch;
}

beforeEach(async () => {
  stub();
  paid = [];
  delayMs = 0;
  __resetDatabentoCachesForTests();
  await prisma.marketDataCoverage.deleteMany({});
  await prisma.marketCandle.deleteMany({});
});

after(async () => {
  globalThis.fetch = realFetch;
  await disconnectPrisma();
});

const CUTOFF = "2026-12-23T12:00:00.000Z";

describe("market_data_coverage (PostgreSQL)", () => {
  test("a worker restart does not buy covered intervals again", async () => {
    const first = await new DatabentoMarketDataProvider().getDelayedBars({ symbols: ["SPY", "NVDA", "XYZ"], cutoffIso: CUTOFF });
    const bought = paid.length;
    assert.ok(bought > 0);
    assert.equal(first.latestBySymbol.get("SPY")?.observedAt, "2026-12-22T20:59:00.000Z");
    const rows = await prisma.marketDataCoverage.groupBy({ by: ["status"], _count: { _all: true } });
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.status, r._count._all])).empty > 0, true);

    __resetDatabentoCachesForTests();
    const restarted = await new DatabentoMarketDataProvider().getDelayedBars({ symbols: ["SPY", "NVDA", "XYZ"], cutoffIso: CUTOFF });
    assert.equal(paid.length, bought, "zero paid requests after the restart");
    assert.equal(restarted.providerRequests, 0);
    assert.deepEqual(restarted.latestBySymbol.get("NVDA"), first.latestBySymbol.get("NVDA"));
    assert.equal(restarted.previousCloseBySymbol?.get("SPY"), first.previousCloseBySymbol?.get("SPY"));
  });

  test("two workers racing for the same window buy it once (job_leases lock)", async () => {
    delayMs = 300; // keep the first purchase in flight while the second asks
    const [a, b] = await Promise.all([
      new DatabentoMarketDataProvider().acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" }),
      new DatabentoMarketDataProvider().acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" }),
    ]);
    assert.equal(paid.length, 1, JSON.stringify(paid));
    assert.equal(a.requests + b.requests, 1);
    assert.equal(await prisma.marketCandle.count({ where: { ticker: "SPY", interval: "1m" } }), 390);
    const lease = await prisma.$queryRaw<{ locked_by: string | null }[]>`
      SELECT locked_by FROM job_leases WHERE job_name = ${acquisitionLockName({ provider: "databento", dataset: "EQUS.MINI", schema: "ohlcv-1m", interval: "1m" })}`;
    assert.equal(lease[0]?.locked_by ?? null, null, "the lock is released");
  });

  test("a failed write rolls the bars back with the coverage", async () => {
    const key = { provider: "databento", dataset: "EQUS.MINI", schema: "ohlcv-1m", interval: "1m" as const };
    const t = new Date("2026-12-22T15:00:00Z");
    await assert.rejects(
      prismaCoverageStore.commit(
        key,
        [{ ticker: "SPY", interval: "1m", timestamp: t, open: 1, high: 1, low: 1, close: 1, volume: 1, provider: "databento" }],
        // range_end = range_start violates market_data_coverage_range_check.
        [{ symbol: "SPY", span: { start: t.getTime(), end: t.getTime() }, status: "covered", records: 1, publishedThrough: null }],
      ),
    );
    assert.equal(await prisma.marketCandle.count(), 0);
    assert.equal(await prisma.marketDataCoverage.count(), 0);
  });

  test("the API computes chart gaps from coverage: verified-empty and unpublished ranges are not gaps", async () => {
    const provider = new DatabentoMarketDataProvider();
    await provider.acquireCandles({ symbol: "XYZ", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T18:00:00Z" });
    // XYZ answered with no bars: nothing to queue, although nothing is stored.
    assert.deepEqual(
      await missingCandleRanges("XYZ", "1m", { from: new Date("2026-12-22T14:30:00Z"), to: new Date("2026-12-22T20:59:00Z") }),
      [],
    );
    // SPY: only the uncovered afternoon, and nothing past the publication end.
    const gaps = await missingCandleRanges("SPY", "1m", { from: new Date("2026-12-22T14:30:00Z"), to: new Date("2026-12-24T00:00:00Z") });
    assert.deepEqual(gaps.map((g) => [g.from.toISOString(), g.to.toISOString()]), [
      ["2026-12-22T18:00:00.000Z", "2026-12-23T05:00:00.000Z"],
    ]);
  });

  test("5m and 15m charts are served from the stored minutes: no gap, no second purchase", async () => {
    const provider = new DatabentoMarketDataProvider();
    await provider.acquireCandles({ symbol: "SPY", timeframe: "1m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    assert.equal(paid.length, 1);
    const range = { from: new Date("2026-12-22T14:30:00Z"), to: new Date("2026-12-22T20:59:00Z") };
    // The API side: no gap to queue for either derived interval...
    assert.deepEqual(await missingCandleRanges("SPY", "5m", range), []);
    assert.deepEqual(await missingCandleRanges("SPY", "15m", range), []);
    // ...and the bars it reads are the minutes rolled up, labelled as asked.
    const five = await readCachedCandles("SPY", "5m", range);
    const minutes = await readCachedCandles("SPY", "1m", range);
    assert.equal(minutes.length, 390);
    assert.equal(five.length, 78);
    assert.equal(five[0]!.interval, "5m");
    assert.equal(five[0]!.open, minutes[0]!.open);
    assert.equal(five[0]!.close, minutes[4]!.close);
    assert.equal(five[0]!.volume, minutes.slice(0, 5).reduce((sum, m) => sum + (m.volume ?? 0), 0));
    // The worker asked for the derived intervals too: nothing new was bought.
    await provider.acquireCandles({ symbol: "SPY", timeframe: "5m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    await provider.acquireCandles({ symbol: "SPY", timeframe: "15m", from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" });
    assert.equal(paid.length, 1);
    assert.equal(await prisma.marketCandle.count({ where: { ticker: "SPY", interval: { in: ["5m", "15m"] } } }), 0);
  });

  test("an operator correction invalidates coverage so it is re-bought once", async () => {
    const provider = new DatabentoMarketDataProvider();
    const range = { symbol: "SPY", timeframe: "1m" as const, from: "2026-12-22T14:30:00Z", to: "2026-12-22T21:00:00Z" };
    await provider.acquireCandles(range);
    const key = { provider: "databento", dataset: "EQUS.MINI", schema: "ohlcv-1m", interval: "1m" as const };
    const dry = await invalidateCoverage({ key, symbols: ["SPY"], from: new Date(range.from), to: new Date(range.to), reason: "test", dryRun: true });
    assert.deepEqual(dry, { rows: 1, dryRun: true });
    assert.equal((await provider.acquireCandles(range)).requests, 0, "a dry run changes nothing");
    await invalidateCoverage({ key, symbols: ["SPY"], from: new Date(range.from), to: new Date(range.to), reason: "provider correction", dryRun: false });
    assert.equal((await provider.acquireCandles(range)).requests, 1);
    assert.equal((await provider.acquireCandles(range)).requests, 0);
    assert.equal(await prisma.marketCandle.count({ where: { ticker: "SPY" } }), 390, "bars overwritten, not duplicated");
  });
});
