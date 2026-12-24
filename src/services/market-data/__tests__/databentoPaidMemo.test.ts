import "../../__tests__/providerRetryEnv.js";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  DatabentoMarketDataProvider,
  __resetDatabentoCachesForTests,
} from "../providers/databentoMarketData.provider.js";

/**
 * Regression for the 2026-12-24 market-data pass: EQUS.MINI had published
 * through 2026-12-23T05:00Z, so every refresh asked `timeseries.get_range` for
 * the same 19:30–21:00Z Dec 22 window and paid for 1,402 identical records a
 * minute, until Databento answered 402 account_insufficient_funds. A window end
 * that has not moved is now answered from the earlier paid result.
 *
 * fetch is stubbed (providerRetryEnv: fake key, SERVICE_ROLE=worker), so
 * nothing leaves the process. Metadata endpoints are free; only get_range and
 * the daily-close request are counted as paid.
 */

const realFetch = globalThis.fetch;
const NS = (iso: string) => String(BigInt(Date.parse(iso)) * 1_000_000n);
const IDS: Record<string, number> = { SPY: 1, NVDA: 2, AMD: 3, XYZ: 4 };

let availableEnd = "2026-12-23T05:00:00.000000000Z";
let paid: Array<{ schema: string; symbols: string; end: string }> = [];
let failNextPaid = false;

function bar(symbol: string, iso: string, close: number) {
  return JSON.stringify({
    hd: { ts_event: NS(iso), instrument_id: IDS[symbol] },
    open: close, high: close, low: close, close, volume: 100,
  });
}

beforeEach(() => {
  __resetDatabentoCachesForTests();
  availableEnd = "2026-12-23T05:00:00.000000000Z";
  paid = [];
  failNextPaid = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("metadata.get_dataset_range")) {
      return new Response(JSON.stringify({
        start: "2023-03-28T00:00:00.000000000Z",
        end: availableEnd,
        schema: { "ohlcv-1m": { end: availableEnd }, "ohlcv-1d": { end: availableEnd } },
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
    const symbols = body.get("symbols") ?? "";
    const end = body.get("end") ?? "";
    paid.push({ schema, symbols, end });
    if (failNextPaid) {
      failNextPaid = false;
      return new Response('{"detail":{"case":"account_insufficient_funds"}}', { status: 402 });
    }
    const day = end.slice(0, 10);
    const lines = symbols.split(",").filter((s) => s !== "XYZ").map((s) =>
      schema === "ohlcv-1d"
        ? [bar(s, `${day}T00:00:00.000Z`, 101), bar(s, "2026-12-21T00:00:00.000Z", 99)].join("\n")
        : bar(s, new Date(Date.parse(end) - 60_000).toISOString(), 100 + IDS[s]!),
    );
    return new Response(lines.join("\n"), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const provider = () => new DatabentoMarketDataProvider();
const CUTOFF = "2026-12-24T00:45:00.000Z";

describe("Databento delayed bars: a window end already paid for is not bought again", () => {
  it("answers a second refresh for the same window end without a paid request", async () => {
    const first = await provider().getDelayedBars({ symbols: ["SPY", "NVDA"], cutoffIso: CUTOFF });
    assert.equal(paid.length, 1);
    assert.equal(first.windowEnd, "2026-12-22T21:00:00.000Z");
    assert.equal(first.symbolsFromMemory, 0);
    assert.equal(first.latestBySymbol.get("SPY")?.observedAt, "2026-12-22T20:59:00.000Z");

    const second = await provider().getDelayedBars({ symbols: ["SPY", "NVDA"], cutoffIso: CUTOFF });
    assert.equal(paid.length, 1, "no second paid request");
    assert.equal(second.recordsFetched, 0);
    assert.equal(second.symbolsFromMemory, 2);
    assert.deepEqual(second.latestBySymbol.get("NVDA"), first.latestBySymbol.get("NVDA"));
    assert.equal(second.windowStart, first.windowStart);
  });

  it("asks only for the symbols it has not paid for yet", async () => {
    await provider().getDelayedBars({ symbols: ["SPY", "NVDA"], cutoffIso: CUTOFF });
    const mixed = await provider().getDelayedBars({ symbols: ["SPY", "AMD"], cutoffIso: CUTOFF });
    assert.equal(paid.length, 2);
    assert.equal(paid[1]!.symbols, "AMD");
    assert.deepEqual([...mixed.latestBySymbol.keys()].sort(), ["AMD", "SPY"]);
    assert.equal(mixed.symbolsFromMemory, 1);
  });

  it("buys again once the provider publishes further (a new window end)", async () => {
    await provider().getDelayedBars({ symbols: ["SPY"], cutoffIso: CUTOFF });
    availableEnd = "2026-12-24T05:00:00.000000000Z";
    __resetDatabentoCachesForTests({ keepPaidMemo: true }); // the free range cache expired
    const next = await provider().getDelayedBars({ symbols: ["SPY"], cutoffIso: "2026-12-24T12:00:00.000Z" });
    assert.equal(paid.length, 2);
    assert.equal(next.windowEnd, "2026-12-23T21:00:00.000Z");
    assert.equal(next.latestBySymbol.get("SPY")?.observedAt, "2026-12-23T20:59:00.000Z");
  });

  it("remembers nothing from a paid request that failed", async () => {
    failNextPaid = true;
    await assert.rejects(
      provider().getDelayedBars({ symbols: ["SPY"], cutoffIso: CUTOFF }),
      /402/,
    );
    const retry = await provider().getDelayedBars({ symbols: ["SPY"], cutoffIso: CUTOFF });
    assert.equal(paid.length, 2);
    assert.equal(retry.latestBySymbol.size, 1);
  });

  it("does not re-ask, every minute, for a symbol the provider had no bar for", async () => {
    const first = await provider().getDelayedBars({ symbols: ["XYZ"], cutoffIso: CUTOFF });
    assert.equal(first.latestBySymbol.size, 0);
    const tiers = paid.length; // intraday, session and daily all came back empty
    assert.equal(tiers, 3);
    const again = await provider().getDelayedBars({ symbols: ["XYZ"], cutoffIso: CUTOFF });
    assert.equal(paid.length, tiers);
    assert.equal(again.symbolsFromMemory, 1);
    assert.equal(again.latestBySymbol.size, 0);
  });
});

describe("Databento previous daily closes: the same daily range is not bought again", () => {
  it("serves the second lookup from the first paid answer", async () => {
    const first = await provider().getPreviousDailyCloses(["SPY", "NVDA"], CUTOFF);
    assert.equal(paid.length, 1);
    assert.equal(first.get("SPY"), 99);
    const second = await provider().getPreviousDailyCloses(["NVDA", "SPY"], CUTOFF);
    assert.equal(paid.length, 1);
    assert.deepEqual([...second.entries()].sort(), [...first.entries()].sort());
  });

  it("asks only for a symbol not yet paid for", async () => {
    await provider().getPreviousDailyCloses(["SPY"], CUTOFF);
    const more = await provider().getPreviousDailyCloses(["SPY", "AMD"], CUTOFF);
    assert.equal(paid.length, 2);
    assert.equal(paid[1]!.symbols, "AMD");
    assert.equal(more.size, 2);
  });
});
