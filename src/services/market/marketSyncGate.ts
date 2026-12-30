import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { liveIngestionEnabled } from "../market-data/marketData.service.js";
import { marketSyncPlan, type MarketSyncKind } from "./marketSyncPlan.js";

/**
 * MAY THE MARKET WORKER CALL THE PROVIDER RIGHT NOW? One answer for every
 * worker path that reaches Databento (the scheduled quote refresh and the
 * market-data queue), so they cannot disagree about market hours.
 *
 *   live / demo   unchanged behaviour: a licensed real-time feed, or the mock
 *                 provider (which makes no paid request), is never gated here.
 *   delayed       marketSyncPlan(): intraday during the regular session, one
 *                 final closing sync, otherwise NO REQUEST until the next open.
 *
 * Reads one aggregate from PostgreSQL; never calls a provider.
 */
export type MarketSyncGate = {
  allowed: boolean;
  kind: MarketSyncKind | "live" | "demo";
  reason: string;
  sessionClose: string | null;
  newestStoredAt: string | null;
};

export async function marketSyncGate(now = new Date()): Promise<MarketSyncGate> {
  if (liveIngestionEnabled) {
    return { allowed: true, kind: "live", reason: "licensed real-time feed", sessionClose: null, newestStoredAt: null };
  }
  if (env.MARKET_DATA_PROVIDER === "mock") {
    return { allowed: true, kind: "demo", reason: "mock provider", sessionClose: null, newestStoredAt: null };
  }
  const newest = await prisma.marketQuotesLatest
    .aggregate({ _max: { observedAt: true }, where: { isMock: false } })
    .then((r) => r._max.observedAt ?? null)
    .catch(() => null);
  const plan = marketSyncPlan({ now, delayMinutes: env.MARKET_DATA_DELAY_MINUTES, newestStoredAt: newest });
  return {
    allowed: plan.kind !== "none",
    kind: plan.kind,
    reason: plan.reason,
    sessionClose: plan.sessionClose,
    newestStoredAt: newest?.toISOString() ?? null,
  };
}
