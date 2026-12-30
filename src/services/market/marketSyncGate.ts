import { Prisma } from "@prisma/client";

import { env } from "../../config/env.js";
import { WORKER_MARKET_SYMBOLS } from "../../config/ingestion.js";
import { prisma } from "../../lib/prisma.js";
import { liveIngestionEnabled } from "../market-data/marketData.service.js";
import { getMarketDataProvider } from "../market-data/marketDataProvider.factory.js";
import { marketSyncPlan, publicationCatchUp, type MarketSyncKind } from "./marketSyncPlan.js";

/**
 * MAY THE MARKET WORKER CALL THE PROVIDER RIGHT NOW? One answer for every
 * worker path that reaches Databento (the scheduled quote refresh and the
 * market-data queue), so they cannot disagree about market hours.
 *
 *   live / demo        unchanged behaviour: a licensed real-time feed, or the
 *                      mock provider (no paid request), is never gated here.
 *   intraday           regular session open.
 *   final_close        once after close + delay, while the closing bar is
 *                      missing (bounded window; see marketSyncPlan).
 *   publication_catch_up
 *                      market closed, but the provider has PUBLISHED a regular
 *                      session that a stored symbol in scope lacks (e.g. when
 *                      the live-edge probe failed and only the daily, T+1
 *                      boundary was known). Checked with free metadata only.
 *   none               nothing to fetch: NO paid request until one of the above.
 *
 * Scope: the scheduled job's fixed symbol list, or the symbols of the queue's
 * pending QUOTE jobs — so one symbol that already has the close does not shut
 * the gate for the others.
 *
 * Paid requests are still made only by the caller, and repeated identical
 * windows are answered by the provider's paid-result memo.
 */
export type MarketSyncGate = {
  allowed: boolean;
  kind: MarketSyncKind | "publication_catch_up" | "live" | "demo";
  reason: string;
  sessionClose: string | null;
  newestStoredAt: string | null;
  publishedThrough?: string | null;
  laggingSymbols?: number;
};

export type MarketSyncScope = "scheduled" | "queue";

async function storedTimesFor(scope: MarketSyncScope): Promise<(Date | null)[]> {
  if (scope === "scheduled") {
    const rows = await prisma.marketQuotesLatest.findMany({
      where: { isMock: false, symbol: { in: [...WORKER_MARKET_SYMBOLS] } },
      select: { observedAt: true },
    });
    return rows.map((r) => r.observedAt ?? null);
  }
  const rows = await prisma.$queryRaw<{ observed_at: Date | null }[]>(Prisma.sql`
    SELECT max(q.observed_at) AS observed_at
      FROM market_data_jobs j
      LEFT JOIN market_quotes_latest q ON q.symbol = j.ticker AND q.is_mock = false
     WHERE j.status = 'PENDING' AND j.job_type = 'QUOTE'
     GROUP BY j.ticker`);
  return rows.map((r) => r.observed_at ?? null);
}

async function providerPublishedThrough(): Promise<Date | null> {
  try {
    const provider = getMarketDataProvider();
    if (typeof provider.publishedThrough !== "function") return null;
    const iso = await provider.publishedThrough();
    return iso ? new Date(iso) : null;
  } catch {
    // Unknown publication state (auth failure, outage): fall back to the time
    // rule alone, which never opens the gate overnight.
    return null;
  }
}

export async function marketSyncGate(
  options: { scope?: MarketSyncScope; now?: Date } = {},
): Promise<MarketSyncGate> {
  if (liveIngestionEnabled) {
    return { allowed: true, kind: "live", reason: "licensed real-time feed", sessionClose: null, newestStoredAt: null };
  }
  if (env.MARKET_DATA_PROVIDER === "mock") {
    return { allowed: true, kind: "demo", reason: "mock provider", sessionClose: null, newestStoredAt: null };
  }
  const now = options.now ?? new Date();
  const scope = options.scope ?? "scheduled";
  const newest = await prisma.marketQuotesLatest
    .aggregate({ _max: { observedAt: true }, where: { isMock: false } })
    .then((r) => r._max.observedAt ?? null)
    .catch(() => null);
  const plan = marketSyncPlan({ now, delayMinutes: env.MARKET_DATA_DELAY_MINUTES, newestStoredAt: newest });
  const base = { sessionClose: plan.sessionClose, newestStoredAt: newest?.toISOString() ?? null };
  if (plan.kind !== "none") return { allowed: true, kind: plan.kind, reason: plan.reason, ...base };

  const publishedThrough = await providerPublishedThrough();
  const storedAt = await storedTimesFor(scope).catch(() => [] as (Date | null)[]);
  const catchUp = publicationCatchUp({ publishedThrough, storedAt });
  const extra = { publishedThrough: publishedThrough?.toISOString() ?? null, laggingSymbols: catchUp.lagging };
  if (catchUp.due) {
    return { allowed: true, kind: "publication_catch_up", reason: catchUp.reason, ...base, ...extra };
  }
  return { allowed: false, kind: "none", reason: `${plan.reason}; ${catchUp.reason}`, ...base, ...extra };
}
