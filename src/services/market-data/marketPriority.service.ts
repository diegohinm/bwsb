import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { BUCKET_MINUTES } from "../social/tickerActivity.service.js";
import { MARKET_PRIORITY, type MarketPriority } from "./marketDataQueue.service.js";

/**
 * WHICH SYMBOLS DESERVE MARKET DATA, AND HOW URGENTLY.
 *
 * This is the join between the two pipelines, and it runs in ONE DIRECTION
 * ONLY: Reddit activity (already in Postgres) decides what the market worker
 * should go and fetch. Nothing here is called while ingesting a Reddit item,
 * and nothing here can make a Reddit write wait — it is a scheduled read of
 * tables that are already written.
 *
 * That direction is the whole architecture in miniature. The forbidden shape is
 *
 *     reddit item → ticker detected → Databento → save
 *
 * and the shape implemented is
 *
 *     reddit item → save … (later, separately) … DB → queue → Databento → DB
 *
 * WHY PRIORITY EXISTS AT ALL. The previous design refreshed sixteen hardcoded
 * symbols at one rate. Everything else got nothing, and the sixteen got the same
 * attention whether or not anyone was looking. Ranking demand lets a small,
 * fixed provider budget go to the symbols someone is about to look at.
 */

/**
 * THE SEVEN TIERS (data infrastructure, 2026-12-30). Each symbol gets its best
 * tier; tiers map onto the EXISTING queue priorities (1–4) so rows already in
 * market_data_jobs keep their meaning and the claim order is unchanged:
 *
 *   P0  open yolo bets and active banbets — they resolve against prices   → REALTIME
 *       (their QUOTES; the 1-minute bars a YOLOPulse bet is settled from are
 *       bought by jobs/acquirePredictionEvidence from the same bets, see
 *       predictionEvidence.service.ts. Official Banbets are settled by the WSB
 *       bot's verdict and candidate ones from stored quotes, so neither needs
 *       minute bars.)
 *   P1  the top N trending tickers (Top Tickers)                         → REALTIME
 *   P2  watchlists, portfolios, open virtual positions                   → REALTIME
 *   P3  benchmarks SPY QQQ DIA IWM and the MAG7                          → TRENDING
 *   P4  the top 100 mentioned in the last 24 h                           → TRENDING
 *   P5  any other recent mention (capped by MAX_ACTIVE_SYMBOLS)          → ACTIVE
 *   P6  everything else the worker keeps warm                            → BACKGROUND
 */
export type MarketTier = "P0" | "P1" | "P2" | "P3" | "P4" | "P5" | "P6";

export const TIER_QUEUE_PRIORITY: Record<MarketTier, MarketPriority> = {
  P0: MARKET_PRIORITY.REALTIME,
  P1: MARKET_PRIORITY.REALTIME,
  P2: MARKET_PRIORITY.REALTIME,
  P3: MARKET_PRIORITY.TRENDING,
  P4: MARKET_PRIORITY.TRENDING,
  P5: MARKET_PRIORITY.ACTIVE,
  P6: MARKET_PRIORITY.BACKGROUND,
};

export const BENCHMARK_SYMBOLS = ["SPY", "QQQ", "DIA", "IWM"] as const;
export const MAG7_SYMBOLS = ["AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA"] as const;

/** Symbols ranked this far up Top Tickers are treated as about-to-be-viewed (P1). */
const TRENDING_LIMIT = Number(process.env.MARKET_PRIORITY_TRENDING_TOP_N ?? 20) || 20;
/** P4: the wider top of the mention ranking. */
const TOP_MENTIONED_LIMIT = Number(process.env.MARKET_PRIORITY_TOP_MENTIONED_N ?? 100) || 100;

/** How far back "Reddit is currently talking about this" reaches. */
const ACTIVE_WINDOW_HOURS = 24;

/** Bound on one sweep, so a busy day cannot enqueue thousands of jobs. */
export const MAX_ACTIVE_SYMBOLS = 300;

export type PrioritizedTicker = { ticker: string; priority: MarketPriority; reason: string; tier?: MarketTier };

/** P0: symbols an open bet will be resolved against. */
async function betSymbols(now: Date): Promise<Set<string>> {
  const [yolo, banbets] = await Promise.all([
    prisma.yoloBets.findMany({
      where: { status: "active", resolvedAt: null },
      select: { ticker: true },
      distinct: ["ticker"],
    }),
    prisma.wsbBanbets.findMany({
      where: { resolvedAt: null, expiresAt: { gte: new Date(now.getTime() - 86_400_000) } },
      select: { ticker: true },
      distinct: ["ticker"],
    }),
  ]);
  const out = new Set<string>();
  for (const row of [...yolo, ...banbets]) if (row.ticker) out.add(row.ticker.toUpperCase());
  return out;
}

/**
 * Symbols someone has an explicit, standing interest in.
 *
 * A watchlist entry or an open position is a statement that this person wants to
 * know what the symbol is doing — the strongest demand signal available, and one
 * that does not depend on anybody having a page open this second.
 */
async function heldSymbols(): Promise<Set<string>> {
  const [watchlist, portfolio, virtual] = await Promise.all([
    prisma.userWatchlistItems.findMany({ select: { ticker: true }, distinct: ["ticker"] }),
    prisma.userPortfolioPositions.findMany({ select: { ticker: true }, distinct: ["ticker"] }),
    prisma.virtualPositions.findMany({
      // A closed position is history; its symbol needs no live quote.
      where: { ticker: { not: null }, quantity: { not: 0 } },
      select: { ticker: true },
      distinct: ["ticker"],
    }),
  ]);

  const out = new Set<string>();
  for (const row of [...watchlist, ...portfolio, ...virtual]) {
    if (row.ticker) out.add(row.ticker.toUpperCase());
  }
  return out;
}

/**
 * Symbols Reddit is talking about, most-discussed first.
 *
 * Read from `ticker_activity`, which is exactly what Top Tickers reads — so the
 * market worker refreshes the symbols the summary is about to display, rather
 * than a list maintained separately and drifting from it.
 */
async function discussedSymbols(now: Date): Promise<string[]> {
  const since = new Date(now.getTime() - ACTIVE_WINDOW_HOURS * 3_600_000);

  const rows = await prisma.$queryRaw<{ ticker: string }[]>(Prisma.sql`
    SELECT ticker
      FROM ticker_activity
     WHERE bucket_minutes = ${BUCKET_MINUTES}
       AND bucket_start >= ${since}
     GROUP BY ticker
     ORDER BY sum(mentions) DESC
     LIMIT ${MAX_ACTIVE_SYMBOLS}`);

  return rows.map((r) => r.ticker);
}

/**
 * The full demand picture, deduplicated, best priority per symbol.
 *
 * A symbol can qualify twice — NVDA is both trending and in half the watchlists.
 * The strongest claim wins, so a held symbol is never demoted by also being
 * merely popular.
 */
export async function resolveMarketPriorities(now = new Date()): Promise<PrioritizedTicker[]> {
  const [bets, held, discussed] = await Promise.all([
    betSymbols(now).catch(() => new Set<string>()),
    heldSymbols(),
    discussedSymbols(now),
  ]);
  return rankMarketDemand({ bets, held, discussed });
}

/** The tiering itself, pure — exported for tests. Best (lowest) tier wins. */
export function rankMarketDemand(input: {
  bets: Iterable<string>;
  held: Iterable<string>;
  discussed: readonly string[];
}): PrioritizedTicker[] {
  const order: MarketTier[] = ["P0", "P1", "P2", "P3", "P4", "P5", "P6"];
  const best = new Map<string, PrioritizedTicker>();
  const claim = (raw: string, tier: MarketTier, reason: string) => {
    const ticker = raw.toUpperCase();
    const existing = best.get(ticker);
    if (existing?.tier && order.indexOf(existing.tier) <= order.indexOf(tier)) return;
    best.set(ticker, { ticker, priority: TIER_QUEUE_PRIORITY[tier], reason, tier });
  };

  for (const ticker of input.bets) claim(ticker, "P0", "open-bet");
  input.discussed.slice(0, TRENDING_LIMIT).forEach((t) => claim(t, "P1", "top-mentioned"));
  for (const ticker of input.held) claim(ticker, "P2", "watchlist-or-position");
  for (const ticker of [...BENCHMARK_SYMBOLS, ...MAG7_SYMBOLS]) claim(ticker, "P3", "benchmark");
  input.discussed.slice(TRENDING_LIMIT, TOP_MENTIONED_LIMIT).forEach((t) => claim(t, "P4", "top-100-mentioned"));
  input.discussed.slice(TOP_MENTIONED_LIMIT).forEach((t) => claim(t, "P5", "reddit-active"));

  return [...best.values()].sort(
    (a, b) => order.indexOf(a.tier!) - order.indexOf(b.tier!) || a.ticker.localeCompare(b.ticker),
  );
}
