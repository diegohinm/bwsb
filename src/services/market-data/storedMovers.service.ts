import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import type { MarketMover, MarketSession } from "./marketData.types.js";

/**
 * MARKET MOVERS FROM STORED QUOTES — no provider call.
 *
 * WHY. Databento has no screener: `getMarketMovers` on that provider threw
 * "movers require a batch screener job (not implemented)", the service fell
 * back to demo rows, the job refused to store demo rows, and with no snapshot
 * ever written every run failed (9,599 errors in 7 days to 2026-12-29).
 *
 * WHAT IT IS. A ranking of the TRACKED UNIVERSE — the symbols the market
 * worker already refreshes (held, trending and discussed tickers, benchmarks)
 * — by absolute regular-session % change, from market_quotes_latest. It is NOT
 * a whole-market screener, and the response says so (`scope`), so the panel can
 * never be read as "the biggest movers in the US market".
 */

export type MoversScope = {
  kind: "tracked_universe";
  /** Symbols with a usable stored quote considered for the ranking. */
  symbols: number;
  /** Newest observation among them (delayed regular-session data). */
  asOf: string | null;
  description: string;
};

export type StoredMovers = { movers: MarketMover[]; scope: MoversScope };

type Row = {
  symbol: string;
  price: number | null;
  change_pct: number | null;
  volume: number | null;
  observed_at: Date | null;
};

/** Pure ranking — exported for tests. Largest absolute move first; ties by volume. */
export function rankMovers(rows: Row[], limit: number, session: MarketSession): MarketMover[] {
  return rows
    .filter((r) => r.price !== null && r.price > 0 && r.change_pct !== null && Number.isFinite(r.change_pct))
    .sort(
      (a, b) =>
        Math.abs(b.change_pct!) - Math.abs(a.change_pct!) ||
        (b.volume ?? 0) - (a.volume ?? 0) ||
        a.symbol.localeCompare(b.symbol),
    )
    .slice(0, Math.max(0, limit))
    .map((r) => ({
      symbol: r.symbol,
      price: r.price,
      changePct: r.change_pct,
      volume: r.volume,
      session,
      timestamp: (r.observed_at ?? new Date(0)).toISOString(),
    }));
}

export async function computeStoredMovers(params: {
  session: MarketSession;
  limit: number;
  /** Ignore quotes older than this (a symbol dropped from the universe). */
  maxAgeHours?: number;
  now?: Date;
}): Promise<StoredMovers> {
  const now = params.now ?? new Date();
  const since = new Date(now.getTime() - (params.maxAgeHours ?? 96) * 3_600_000);
  const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT symbol,
           price::float8      AS price,
           change_pct::float8 AS change_pct,
           volume::float8     AS volume,
           observed_at
      FROM market_quotes_latest
     WHERE is_mock = false
       AND provider IS NOT NULL AND provider <> 'mock'
       AND coalesce(session, 'regular') = 'regular'
       AND observed_at >= ${since}`);
  const usable = rows.filter((r) => r.price !== null && r.change_pct !== null);
  const newest = usable.reduce<Date | null>((m, r) => (r.observed_at && (!m || r.observed_at > m) ? r.observed_at : m), null);
  return {
    movers: params.session === "regular" ? rankMovers(usable, params.limit, params.session) : [],
    scope: {
      kind: "tracked_universe",
      symbols: usable.length,
      asOf: newest?.toISOString() ?? null,
      description:
        "Largest regular-session moves among the symbols YOLOPulse tracks (held, trending and discussed tickers, benchmarks) — not a whole-market screener.",
    },
  };
}
