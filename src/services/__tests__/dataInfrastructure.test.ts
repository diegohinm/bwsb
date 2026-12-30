import "../../providers/reddit/__tests__/helpers.js";

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { ResponseCache } from "../../lib/responseCache.js";
import { marketSyncPlan, publicationCatchUp } from "../market/marketSyncPlan.js";
import { rankMovers } from "../market-data/storedMovers.service.js";
import { BENCHMARK_SYMBOLS, MAG7_SYMBOLS, rankMarketDemand } from "../market-data/marketPriority.service.js";
import { MARKET_PRIORITY } from "../market-data/marketDataQueue.service.js";
import { classifyStream, type ProviderHealth } from "../ingestion/dataPipelineHealth.service.js";

const MIN = 60_000;

describe("response cache (layer 3)", () => {
  const make = (now: { t: number }) =>
    new ResponseCache({ a: { ttlMs: 10_000 }, user: { ttlMs: 10_000, perUser: true } }, 3, () => now.t);

  it("serves hits, re-loads after expiry, and shares one load between concurrent misses", async () => {
    const now = { t: 0 };
    const cache = make(now);
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const load = async () => {
      loads += 1;
      await gate;
      return loads;
    };
    const burst = Promise.all(Array.from({ length: 25 }, () => cache.get({ namespace: "a", key: "k", load })));
    release();
    const values = await burst;
    assert.equal(loads, 1, "stampede protection: one load for 25 concurrent misses");
    assert.ok(values.every((v) => v === 1));
    assert.equal(await cache.get({ namespace: "a", key: "k", load }), 1, "hit");
    now.t = 10_001;
    assert.equal(await cache.get({ namespace: "a", key: "k", load: async () => 99 }), 99, "expired → loader");
  });

  it("never caches a failure", async () => {
    const cache = make({ t: 0 });
    await assert.rejects(cache.get({ namespace: "a", key: "x", load: async () => { throw new Error("db down"); } }));
    assert.equal(await cache.get({ namespace: "a", key: "x", load: async () => "ok" }), "ok");
  });

  it("is bounded (LRU) and isolates users", async () => {
    const cache = make({ t: 0 });
    for (const k of ["1", "2", "3", "4"]) await cache.get({ namespace: "a", key: k, load: async () => k });
    assert.equal(cache.snapshot().entries, 3);
    assert.equal(cache.snapshot().evictions, 1);
    const alice = await cache.get({ namespace: "user", key: "me", userId: "alice", load: async () => "alice-data" });
    const bob = await cache.get({ namespace: "user", key: "me", userId: "bob", load: async () => "bob-data" });
    assert.equal(alice, "alice-data");
    assert.equal(bob, "bob-data");
    await assert.rejects(cache.get({ namespace: "user", key: "me", load: async () => "x" }), /per-user/);
  });

  it("drops a namespace when another process bumps its version", async () => {
    const cache = make({ t: 0 });
    cache.applyVersions([{ namespace: "a", version: 1n }]);
    await cache.get({ namespace: "a", key: "k", load: async () => "old" });
    const changed = cache.applyVersions([{ namespace: "a", version: 2n }]);
    assert.deepEqual(changed, ["a"]);
    assert.equal(await cache.get({ namespace: "a", key: "k", load: async () => "new" }), "new");
  });
});

describe("cache expiry never reaches a provider", () => {
  // Source scan: the modules behind every cached route, and the cache itself,
  // import no provider module. Expiry can therefore only cost a DB read.
  const SRC = join(process.cwd(), "src");
  const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  const FORBIDDEN = [
    /providers\/reddit\/(httpClient|ArcticShiftProvider|MindcaseProvider)/,
    /reddit\/sources\/liveAdapters/,
    /marketDataProvider\.factory/,
    /databentoMarketData\.provider/,
    /meteredRedditFetcher/,
  ];
  function reachable(entry: string): Set<string> {
    const seen = new Set<string>();
    const stack = [entry];
    while (stack.length) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      let text: string;
      try {
        text = strip(readFileSync(join(SRC, cur), "utf8"));
      } catch {
        continue;
      }
      for (const m of text.matchAll(/from\s+"(\.[^"]+)\.js"/g)) {
        const dir = cur.split("/").slice(0, -1);
        for (const part of m[1]!.split("/")) {
          if (part === ".") continue;
          if (part === "..") dir.pop();
          else dir.push(part);
        }
        stack.push(`${dir.join("/")}.ts`);
      }
    }
    return seen;
  }
  for (const entry of ["lib/responseCache.ts", "services/cache/cacheVersions.ts", "services/ingestion/dataPipelineHealth.service.ts", "services/market-data/storedMovers.service.ts"]) {
    it(`${entry} cannot reach a provider`, () => {
      const offenders = [...reachable(entry)].filter((f) => FORBIDDEN.some((re) => re.test(f)));
      assert.deepEqual(offenders, []);
    });
  }
  it("routes never import a provider adapter or the metered fetcher directly", () => {
    const routes = readdirSync(join(SRC, "routes")).filter((f) => f.endsWith(".ts") && statSync(join(SRC, "routes", f)).isFile());
    const offenders = routes.filter((f) => {
      const code = strip(readFileSync(join(SRC, "routes", f), "utf8"));
      return /reddit\/sources\/liveAdapters|meteredRedditFetcher|databentoMarketData\.provider/.test(code);
    });
    assert.deepEqual(offenders, []);
  });
});

describe("stored-quote market movers", () => {
  const row = (symbol: string, changePct: number | null, price: number | null = 10, volume = 0) => ({
    symbol, price, change_pct: changePct, volume, observed_at: new Date("2026-12-28T20:59:00Z"),
  });
  it("ranks by absolute move, both directions, and drops unusable quotes", () => {
    const out = rankMovers([row("A", 2), row("B", -9), row("C", 5), row("D", null), row("E", 50, null)], 3, "regular");
    assert.deepEqual(out.map((m) => m.symbol), ["B", "C", "A"]);
    assert.equal(out[0]!.changePct, -9);
  });
});

describe("market session sync plan", () => {
  const plan = (iso: string, newest: string | null) =>
    marketSyncPlan({ now: new Date(iso), delayMinutes: 15, newestStoredAt: newest ? new Date(newest) : null });
  it("syncs intraday during the regular session", () => {
    assert.equal(plan("2026-12-29T15:00:00Z", null).kind, "intraday"); // Tue 10:00 ET
  });
  it("makes one final closing sync after close + delay, then nothing", () => {
    assert.equal(plan("2026-12-29T21:05:00Z", "2026-12-29T20:40:00Z").kind, "none", "before close + 15 min");
    assert.equal(plan("2026-12-29T21:20:00Z", "2026-12-29T20:40:00Z").kind, "final_close");
    assert.equal(plan("2026-12-29T21:25:00Z", "2026-12-29T20:59:00Z").kind, "none", "closing bar stored");
    assert.equal(plan("2026-12-30T03:00:00Z", "2026-12-29T20:40:00Z").kind, "none", "bounded retry window");
  });
  it("makes no request on weekends, holidays, or overnight", () => {
    assert.equal(plan("2027-01-02T16:00:00Z", "2026-12-31T20:59:00Z").kind, "none"); // Saturday
    assert.equal(plan("2027-01-01T16:00:00Z", "2026-12-31T20:59:00Z").kind, "none"); // New Year's Day
  });
  it("respects an early close", () => {
    // 2026-12-24 is an early close (13:00 ET = 18:00Z).
    assert.equal(plan("2026-12-24T18:30:00Z", "2026-12-24T17:30:00Z").kind, "final_close");
  });
  it("catches up a session the provider published after hours (T+1), so closes are not deferred to the next open", () => {
    const d = (iso: string | null) => (iso ? new Date(iso) : null);
    // 2026-12-30T05:00Z: EQUS.MINI has published the 12-29 session.
    const published = d("2026-12-30T05:00:00Z");
    assert.equal(publicationCatchUp({ publishedThrough: published, storedAt: [d("2026-12-28T20:59:00Z")] }).due, true);
    assert.equal(
      publicationCatchUp({ publishedThrough: published, storedAt: [d("2026-12-29T20:59:00Z"), d("2026-12-29T20:59:00Z")] }).due,
      false,
      "already has the 12-29 close: nothing to fetch overnight",
    );
    // One symbol with the close must not shut the gate for a laggard.
    const mixed = publicationCatchUp({ publishedThrough: published, storedAt: [d("2026-12-29T20:59:00Z"), d("2026-12-28T20:59:00Z")] });
    assert.equal(mixed.due, true);
    assert.equal(mixed.lagging, 1);
    // Christmas: the 12-24 early-close session is published on 12-25 (a holiday).
    assert.equal(publicationCatchUp({ publishedThrough: d("2026-12-25T05:00:00Z"), storedAt: [d("2026-12-23T20:59:00Z")] }).due, true);
    // Never-fetched symbols and an unknown publication end never open the gate.
    assert.equal(publicationCatchUp({ publishedThrough: published, storedAt: [null] }).due, false);
    assert.equal(publicationCatchUp({ publishedThrough: null, storedAt: [d("2026-12-01T20:59:00Z")] }).due, false);
  });
  it("every worker path that reaches Databento asks the gate first (source scan)", () => {
    const body = (file: string, fn: string) => {
      const text = readFileSync(join(process.cwd(), "src", file), "utf8");
      const start = text.indexOf(`export async function ${fn}(`);
      assert.ok(start >= 0, `${fn} not found in ${file}`);
      return text.slice(start);
    };
    const queue = body("workers/market/databentoWorker.ts", "runMarketDataQueue");
    assert.ok(queue.indexOf("await marketSyncGate(") >= 0, "the queue consults marketSyncGate");
    assert.ok(queue.indexOf("await marketSyncGate(") < queue.indexOf("claimMarketDataJobs("), "before claiming any job");
    const quotes = body("jobs/refreshMarketQuotes.job.ts", "refreshMarketQuotes");
    assert.ok(quotes.indexOf("await marketSyncGate(") >= 0, "the quote refresh consults marketSyncGate");
    assert.ok(quotes.indexOf("await marketSyncGate(") < quotes.indexOf("refreshViaDelayedBars(symbols)"), "before the delayed fetch");
  });
});

describe("market symbol tiers P0–P6", () => {
  it("gives each symbol its best tier and keeps the queue priorities", () => {
    const ranked = rankMarketDemand({ bets: ["gme"], held: ["AAPL", "XYZ"], discussed: ["NVDA", "GME", "PLTR"] });
    const by = new Map(ranked.map((r) => [r.ticker, r]));
    assert.equal(by.get("GME")!.tier, "P0");
    assert.equal(by.get("NVDA")!.tier, "P1");
    assert.equal(by.get("XYZ")!.tier, "P2");
    assert.equal(by.get("AAPL")!.tier, "P2", "held beats benchmark");
    assert.equal(by.get("SPY")!.tier, "P3");
    assert.equal(by.get("GME")!.priority, MARKET_PRIORITY.REALTIME);
    assert.equal(by.get("SPY")!.priority, MARKET_PRIORITY.TRENDING);
    for (const s of [...BENCHMARK_SYMBOLS, ...MAG7_SYMBOLS]) assert.ok(by.has(s), s);
    assert.equal(ranked[0]!.ticker, "GME");
  });
});

describe("data pipeline health status", () => {
  const now = new Date("2026-12-29T15:00:00Z");
  const p = (provider: ProviderHealth["provider"], over: Partial<ProviderHealth> = {}): ProviderHealth => ({
    provider, blocker: null, circuit: "CLOSED", consecutiveFailures: 0, cooldownUntil: null,
    lastAttemptAt: now.toISOString(), lastSuccessAt: new Date(now.getTime() - MIN).toISOString(),
    checkpointPublishedAt: null, lastErrorCode: null, lastError: null, ...over,
  });
  const chain = ["arctic_shift", "fetchlayer"] as const;
  it("distinguishes healthy, failover, failed, blocked and unverified", () => {
    assert.equal(classifyStream({ providers: [p("arctic_shift"), p("fetchlayer")], chain: [...chain], intervalMs: MIN, now }).status, "HEALTHY");
    assert.equal(classifyStream({ providers: [p("arctic_shift", { circuit: "OPEN" }), p("fetchlayer")], chain: [...chain], intervalMs: MIN, now }).status, "DEGRADED");
    assert.equal(classifyStream({ providers: [p("arctic_shift", { circuit: "OPEN" }), p("fetchlayer", { blocker: "disabled" })], chain: [...chain], intervalMs: MIN, now }).status, "FAILED");
    assert.equal(classifyStream({ providers: [p("arctic_shift", { blocker: "disabled" })], chain: ["arctic_shift"], intervalMs: MIN, now }).status, "BLOCKED");
    assert.equal(classifyStream({ providers: [p("arctic_shift", { lastAttemptAt: null, lastSuccessAt: null, circuit: "OPEN" })], chain: ["arctic_shift"], intervalMs: MIN, now }).status, "UNVERIFIED");
    assert.equal(classifyStream({ providers: [p("arctic_shift", { lastSuccessAt: new Date(now.getTime() - 60 * MIN).toISOString() })], chain: ["arctic_shift"], intervalMs: MIN, now }).status, "DEGRADED");
  });
});
