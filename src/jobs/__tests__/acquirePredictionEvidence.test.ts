import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

// Provider before marketCoverage (see the job's import note).
import { databentoCandleCoverageKey } from "../../services/market-data/providers/databentoMarketData.provider.js";
import { acquireCoverage, memoryCoverageStore, type Span } from "../../services/market-data/marketCoverage.js";
import { acquirePredictionEvidence, type EvidenceDeps } from "../acquirePredictionEvidence.job.js";
import { requirementsFor, type ActivePrediction } from "../../services/market-data/predictionEvidence.service.js";
import { resolvePrediction } from "../../services/arena/betResolution.service.js";
import { regularSessionSpans } from "../../services/market/usMarketCalendar.js";

/**
 * Resolution evidence is bought on the worker's schedule, from the active bets
 * themselves — never because somebody opened a chart — through the shared
 * coverage-based acquisition: one request per missing span for every symbol
 * missing it, nothing twice, nothing outside the regular session, nothing past
 * the display cutoff, nothing over the cap or the daily budget.
 *
 * The acquisition here is the REAL acquireCoverage over the in-memory coverage
 * store; only the provider's HTTP call is a counting fake.
 */

const KEY = databentoCandleCoverageKey("1m");
const MIN = 60_000;
const at = (iso: string) => new Date(iso);
// Tuesday 2026-12-29: a full regular session, 14:30Z–21:00Z.
const SESSION_OPEN = "2026-12-29T14:30:00Z";

let seq = 0;
function bet(ticker: string, entry: string, expires = "2026-12-31T21:00:00Z", championship = false): ActivePrediction {
  seq += 1;
  return { id: `bet-${seq}`, ticker, entryAt: at(entry), expiresAt: at(expires), championship };
}

type Call = { symbols: string[]; span: Span };

function harness(options: {
  predictions: () => ActivePrediction[];
  now: () => Date;
  known?: string[];
  budget?: number;
  maxInstruments?: number;
  usedToday?: () => number;
  gateAllowed?: () => boolean;
  enabled?: boolean;
}) {
  const store = memoryCoverageStore();
  const calls: Call[] = [];
  let loads = 0;
  let minutesBought = 0;
  const deps: EvidenceDeps = {
    now: options.now,
    enabled: options.enabled ?? true,
    providerName: "databento",
    maxInstruments: options.maxInstruments ?? 50,
    dailyBudget: options.budget ?? 20_000,
    delayMinutes: 15,
    gate: async () => ({ allowed: options.gateAllowed?.() ?? true, reason: "test", kind: "intraday" as never }),
    loadPredictions: async () => {
      loads += 1;
      return options.predictions();
    },
    known: async () => new Set(options.known ?? ["NVDA", "AAPL", "TSLA", "SPY", "AMD"]),
    covered: (symbols, span) => store.coveredSpans(KEY, symbols, span),
    usedToday: async () => options.usedToday?.() ?? 0,
    acquire: async (requests) => {
      const published = options.now().getTime() - 15 * MIN;
      let total = { requests: 0, records: 0, alreadyCovered: 0 };
      for (const r of requests) {
        const result = await acquireCoverage({
          store,
          key: KEY,
          symbols: r.symbols,
          span: r.span,
          publishedThrough: new Date(published),
          fetch: async (symbols, span) => {
            calls.push({ symbols: [...symbols].sort(), span });
            const bars = [];
            for (let t = span.start; t < span.end; t += MIN) {
              for (const symbol of symbols) {
                minutesBought += 1;
                bars.push({ symbol, timestamp: new Date(t), open: 100, high: 101, low: 99, close: 100, volume: 10 });
              }
            }
            return bars;
          },
        });
        total = {
          requests: total.requests + result.requests,
          records: total.records + result.records,
          alreadyCovered: total.alreadyCovered + result.alreadyCovered,
        };
      }
      return total;
    },
  };
  return { deps, store, calls, loads: () => loads, minutesBought: () => minutesBought };
}

describe("acquirePredictionEvidence", () => {
  it("is off by default and then touches nothing", async () => {
    const h = harness({ predictions: () => [bet("NVDA", "2026-12-29T14:45:00Z")], now: () => at("2026-12-29T16:00:00Z"), enabled: false });
    const out = await acquirePredictionEvidence(h.deps);
    assert.equal(out.status, "skipped");
    assert.equal(out.providerRequests, 0);
    assert.equal(h.loads(), 0, "not even the bets are read");
    assert.equal(h.calls.length, 0);
  });

  it("a prediction becoming active registers its instrument and buys exactly its published regular-session minutes", async () => {
    let active: ActivePrediction[] = [];
    const h = harness({ predictions: () => active, now: () => at("2026-12-29T16:00:00Z") });
    assert.equal((await acquirePredictionEvidence(h.deps)).status, "success_without_change");
    assert.equal(h.calls.length, 0);

    active = [bet("NVDA", "2026-12-29T14:45:30Z")];
    const out = await acquirePredictionEvidence(h.deps);
    assert.deepEqual(h.calls, [
      // From the entry MINUTE (the resolver reads it) to the display cutoff (16:00 − 15 min).
      { symbols: ["NVDA"], span: { start: Date.parse("2026-12-29T14:45:00Z"), end: Date.parse("2026-12-29T15:45:00Z") } },
    ]);
    assert.equal(out.providerRequests, 1);
    assert.equal(out.symbolMinutesRequested, 60);
  });

  it("ten predictions on NVDA are one instrument and one request", async () => {
    const entries = Array.from({ length: 10 }, (_, i) => `2026-12-29T14:${String(35 + i).padStart(2, "0")}:00Z`);
    const h = harness({ predictions: () => entries.map((e) => bet("NVDA", e)), now: () => at("2026-12-29T16:00:00Z") });
    const out = await acquirePredictionEvidence(h.deps);
    assert.equal(out.instruments, 1);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].symbols, ["NVDA"]);
    assert.equal(h.calls[0].span.start, Date.parse("2026-12-29T14:35:00Z"), "the union of the ten windows");
    assert.equal(h.minutesBought(), 70);
  });

  it("instruments missing the same span share one request", async () => {
    const h = harness({
      predictions: () => [bet("NVDA", SESSION_OPEN), bet("AAPL", SESSION_OPEN), bet("TSLA", SESSION_OPEN)],
      now: () => at("2026-12-29T16:00:00Z"),
    });
    await acquirePredictionEvidence(h.deps);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].symbols, ["AAPL", "NVDA", "TSLA"]);
  });

  it("stored coverage is reused: a repeat run buys nothing, a later run buys only the increment, still batched", async () => {
    let now = at("2026-12-29T16:00:00Z");
    const h = harness({ predictions: () => [bet("NVDA", SESSION_OPEN), bet("AAPL", "2026-12-29T15:00:00Z")], now: () => now });
    await acquirePredictionEvidence(h.deps);
    const first = h.calls.length;
    assert.equal(first, 2, "two different first windows");

    const repeat = await acquirePredictionEvidence(h.deps);
    assert.equal(h.calls.length, first, "nothing bought twice");
    assert.equal(repeat.status, "success_without_change");
    assert.equal(repeat.alreadyCovered, 2);

    now = at("2026-12-29T16:05:00Z");
    await acquirePredictionEvidence(h.deps);
    assert.equal(h.calls.length, first + 1, "the five-minute increment is one request");
    assert.deepEqual(h.calls.at(-1), {
      symbols: ["AAPL", "NVDA"],
      span: { start: Date.parse("2026-12-29T15:45:00Z"), end: Date.parse("2026-12-29T15:50:00Z") },
    });
  });

  it("acquires with nobody visiting: the scheduler is the only caller, and no API route can reach it", async () => {
    const h = harness({ predictions: () => [bet("NVDA", SESSION_OPEN)], now: () => at("2026-12-29T16:00:00Z") });
    await acquirePredictionEvidence(h.deps);
    assert.equal(h.calls.length, 1);

    const worker = readFileSync(new URL("../../worker.ts", import.meta.url), "utf8");
    assert.match(worker, /name: "acquirePredictionEvidence",[\s\S]{0,200}exclusive: true/);
    const routes = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "routes");
    for (const file of readdirSync(routes).filter((f) => f.endsWith(".ts"))) {
      const source = readFileSync(path.join(routes, file), "utf8");
      assert.doesNotMatch(source, /acquirePredictionEvidence|predictionEvidence\.service|acquireMinuteSpans/, file);
    }
  });

  it("a resolved prediction stops being tracked; the instrument stays only while another bet needs it", async () => {
    let now = at("2026-12-29T16:00:00Z");
    const a = bet("NVDA", SESSION_OPEN);
    const b = bet("NVDA", SESSION_OPEN);
    const c = bet("AAPL", SESSION_OPEN);
    let active = [a, b, c];
    const h = harness({ predictions: () => active, now: () => now });
    await acquirePredictionEvidence(h.deps);

    active = [b]; // a and c resolved
    now = at("2026-12-29T16:10:00Z");
    await acquirePredictionEvidence(h.deps);
    assert.deepEqual(h.calls.at(-1)!.symbols, ["NVDA"], "AAPL is no longer bought");

    active = []; // b resolved too
    now = at("2026-12-29T16:20:00Z");
    const calls = h.calls.length;
    const out = await acquirePredictionEvidence(h.deps);
    assert.equal(h.calls.length, calls);
    assert.equal(out.activePredictions, 0);
    // The evidence already bought is kept.
    assert.ok(h.store.candles.size > 0);
  });

  it("budget exhausted: nothing is bought and the bet stays PENDING_VERIFICATION, never lost", async () => {
    const p = bet("NVDA", SESSION_OPEN, "2026-12-29T18:00:00Z");
    const h = harness({ predictions: () => [p], now: () => at("2026-12-29T19:00:00Z"), budget: 100 });
    const out = await acquirePredictionEvidence(h.deps);
    assert.deepEqual(out.deferredByBudget, ["NVDA"]);
    assert.equal(h.calls.length, 0);

    // What the resolver concludes from the (absent) evidence after expiry.
    const outcome = resolvePrediction({
      direction: "up",
      targetPrice: 200,
      entryAt: p.entryAt,
      expiresAt: p.expiresAt,
      now: at("2026-12-29T19:00:00Z"),
      evidence: { bars: [], verified: [], sessions: regularSessionSpans(p.entryAt, p.expiresAt) },
    });
    assert.equal(outcome.status, "pending_verification");
  });

  it("the daily budget is counted across runs and restarts (worker_runs), not per process", async () => {
    const h = harness({ predictions: () => [bet("NVDA", SESSION_OPEN)], now: () => at("2026-12-29T16:00:00Z"), budget: 5_000, usedToday: () => 5_000 });
    const out = await acquirePredictionEvidence(h.deps);
    assert.deepEqual(out.deferredByBudget, ["NVDA"]);
    assert.equal(h.calls.length, 0);
  });

  it("the instrument cap defers the rest; championship instruments are served first, then soonest expiry", async () => {
    const h = harness({
      predictions: () => [
        bet("AMD", SESSION_OPEN, "2026-12-29T20:00:00Z"),
        bet("SPY", SESSION_OPEN, "2027-01-15T21:00:00Z", true),
        bet("TSLA", SESSION_OPEN, "2027-01-05T21:00:00Z"),
      ],
      now: () => at("2026-12-29T16:00:00Z"),
      maxInstruments: 2,
    });
    const out = await acquirePredictionEvidence(h.deps);
    assert.deepEqual(out.selected, ["SPY", "AMD"]);
    assert.deepEqual(out.deferredByCap, ["TSLA"]);
  });

  it("outside trading hours nothing is requested", async () => {
    const h = harness({ predictions: () => [bet("NVDA", SESSION_OPEN)], now: () => at("2026-12-30T02:00:00Z"), gateAllowed: () => false });
    const out = await acquirePredictionEvidence(h.deps);
    assert.equal(out.status, "skipped_market_closed");
    assert.equal(out.providerRequests, 0);
    assert.equal(h.calls.length, 0);
    assert.ok(Number(out.wouldRequestMinutes) > 0, "the plan is reported so the closed-market skip is explainable");
  });

  it("regular session only: an overnight window buys no extended-hours minute", async () => {
    const p = bet("NVDA", "2026-12-29T20:30:00Z", "2026-12-31T21:00:00Z");
    const [req] = requirementsFor([p], Date.parse("2026-12-30T15:00:00Z"));
    assert.deepEqual(req.spans, [
      { start: Date.parse("2026-12-29T20:30:00Z"), end: Date.parse("2026-12-29T21:00:00Z") },
      { start: Date.parse("2026-12-30T14:30:00Z"), end: Date.parse("2026-12-30T15:00:00Z") },
    ]);
  });

  it("never past the display cutoff, and a bet entered after it needs nothing yet", async () => {
    const [late] = requirementsFor([bet("NVDA", "2026-12-29T15:55:00Z")], Date.parse("2026-12-29T15:45:00Z"));
    assert.deepEqual(late.spans, []);
    const h = harness({ predictions: () => [bet("NVDA", "2026-12-29T15:55:00Z")], now: () => at("2026-12-29T16:00:00Z") });
    const out = await acquirePredictionEvidence(h.deps);
    assert.equal(out.nothingPublishedYet, 1);
    assert.equal(h.calls.length, 0);
  });

  it("an instrument the catalog does not know, or that is not a symbol, is refused, not requested", async () => {
    const h = harness({
      predictions: () => [bet("ZZZZ", SESSION_OPEN), bet("NV DA", SESSION_OPEN), bet("NVDA", SESSION_OPEN)],
      now: () => at("2026-12-29T16:00:00Z"),
      known: ["NVDA", "ZZZ"],
    });
    const out = await acquirePredictionEvidence(h.deps);
    assert.deepEqual([...(out.invalidInstruments as string[])].sort(), ["NV DA", "ZZZZ"]);
    assert.deepEqual(h.calls.map((c) => c.symbols), [["NVDA"]]);
  });
});
