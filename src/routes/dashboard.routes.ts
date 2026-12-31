import { readSocialItems } from "../repositories/socialSnapshots.repository.js";
import { lastCalculationFailed } from "../repositories/workerRuns.repository.js";
import { Router, type Response } from "express";

import { ok, fail, asyncHandler } from "../lib/response.js";
import { responseCache } from "../lib/responseCache.js";
import { getDashboardTickerStrip, type TickerStripResponse } from "../services/dashboard/tickerStrip.service.js";
import { getDashboardMarketPulse } from "../services/dashboard/marketPulse.service.js";
import { getDashboardTrendingTickers } from "../services/dashboard/trendingTickers.service.js";
import { isPulseTimeframe, PULSE_TIMEFRAMES } from "../services/social/index.js";
import {
  analyticsAllowedFor,
  presentSocialItem,
  requireRedditAnalytics,
} from "../services/social/redditContentPresentation.service.js";

export const dashboardRouter = Router();

async function sendRanking(res: Response, result: TickerStripResponse) {
  if (await lastCalculationFailed("refreshTickerStrip", result.meta.snapshotAt)) {
    if (!result.data.length) return fail(res, "Ranking calculation failed", 503);
    return ok(res, { ...result, meta: { ...result.meta, refreshFailed: true } });
  }
  return ok(res, result);
}

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 30;

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" ? value : undefined;
}

/**
 * GET /api/dashboard/ticker-strip?timeframe=1h|6h|24h|7d&limit=12
 *
 * Public, read-only, database-only. One consolidated list for the Dashboard's
 * moving ticker tape: the most-mentioned tickers in stored Reddit content (the
 * worker's latest ranking) joined with the latest stored delayed quotes.
 *
 * There is NO mock fallback on either side. A symbol without a real stored
 * quote ships with `quote: null`; a missing or unverifiable ranking returns an
 * empty list with `meta.status = "empty"`; an old ranking is served with
 * `meta.status = "stale"` and its `snapshotAt`; current rows whose window
 * ingestion did not fully cover are served with `meta.status = "partial"` (see
 * `meta.coverage`), never as "ok". A database failure is a 500, so the client
 * shows an error rather than a plausible-looking tape.
 */
dashboardRouter.get(
  "/dashboard/ticker-strip",
  // Rankings and pulse are statistics derived from stored Reddit content.
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const rawTimeframe = req.query.timeframe ?? "24h";
    if (!isPulseTimeframe(rawTimeframe)) {
      return fail(
        res,
        `Unsupported timeframe. Use one of: ${PULSE_TIMEFRAMES.join(", ")}.`,
        400,
      );
    }

    const limitNum = Number(firstString(req.query.limit));
    const limit = Number.isFinite(limitNum)
      ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limitNum)))
      : DEFAULT_LIMIT;

    // Cached DB read (lib/responseCache.ts): expiry re-reads Postgres, never a provider.
    const result = await responseCache.get({
      namespace: "dashboard.ticker-strip",
      key: `${rawTimeframe}:${limit}`,
      load: () => getDashboardTickerStrip({ timeframe: rawTimeframe, limit }),
    });
    return sendRanking(res, result);
  }),
);

const TRENDING_DEFAULT_LIMIT = 5;

/**
 * GET /api/dashboard/trending-tickers?timeframe=1h|6h|24h|7d&limit=5
 *
 * Public, read-only, database-only. The Dashboard's Trending Tickers table: the
 * SAME worker ranking the ticker strip serves (most-mentioned tickers in stored
 * Reddit content), with a competition rank, the company name from the listing
 * directories the catalog job imports, and the latest stored delayed quote.
 *
 * No curated symbol list and no fallback: an unknown name is `companyName:
 * null`, a missing price is `quote: null`, no ranking is `meta.status =
 * "empty"`, an old one is `"stale"` with its `snapshotAt`, an incompletely
 * ingested window is `"partial"`. A database failure is a 500, so the panel
 * shows an error instead of a plausible table.
 */
dashboardRouter.get(
  "/dashboard/trending-tickers",
  // Rankings and pulse are statistics derived from stored Reddit content.
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const rawTimeframe = req.query.timeframe ?? "24h";
    if (!isPulseTimeframe(rawTimeframe)) {
      return fail(
        res,
        `Unsupported timeframe. Use one of: ${PULSE_TIMEFRAMES.join(", ")}.`,
        400,
      );
    }

    const limitNum = Number(firstString(req.query.limit));
    const limit = Number.isFinite(limitNum)
      ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limitNum)))
      : TRENDING_DEFAULT_LIMIT;

    const result = await responseCache.get({
      namespace: "dashboard.trending",
      key: `${rawTimeframe}:${limit}`,
      load: () => getDashboardTrendingTickers({ timeframe: rawTimeframe, limit }),
    });
    return sendRanking(res, result);
  }),
);

/**
 * GET /api/dashboard/market-pulse?timeframe=1h|6h|24h|7d   (default 24h)
 *
 * Public, read-only, database-only. The newest Market Pulse snapshot the worker
 * (jobs/refreshMarketPulse.job.ts) computed from stored Reddit ticker mentions:
 * the 0..100 score, every count it was derived from, the formula version, and
 * a label/description built from those counts.
 *
 * No fallback of any kind. `status` says what the numbers are worth:
 *   ok · stale (old snapshot, served with its snapshotAt) · insufficient (too
 *   few classified mentions — score null) · empty (never computed).
 * A database failure is a 500, so the panel shows an error instead of a needle.
 */
dashboardRouter.get(
  "/dashboard/market-pulse",
  // Rankings and pulse are statistics derived from stored Reddit content.
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const rawTimeframe = req.query.timeframe ?? "24h";
    if (!isPulseTimeframe(rawTimeframe)) {
      return fail(
        res,
        `Unsupported timeframe. Use one of: ${PULSE_TIMEFRAMES.join(", ")}.`,
        400,
      );
    }

    const result = await responseCache.get({
      namespace: "dashboard.market-pulse",
      key: rawTimeframe,
      load: () => getDashboardMarketPulse({ timeframe: rawTimeframe }),
    });
    if (await lastCalculationFailed("refreshMarketPulse", result.snapshotAt)) {
      if (!result.snapshotAt) return fail(res, "Pulse calculation failed", 503);
      return ok(res, { ...result, refreshFailed: true });
    }
    return ok(res, result);
  }),
);

// The general social feed can return demo posts on a cold database. Here only
// expose public excerpts from items carrying a stored ticker association.
dashboardRouter.get(
  "/dashboard/top-mentions/:symbol",
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const ticker = req.params.symbol.toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9.\-^]{0,14}$/.test(ticker)) return fail(res, "Invalid symbol", 400);
    const now = Date.now();
    const since = new Date(now - 86_400_000).toISOString();
    const items = await readSocialItems({ ticker, sinceIso: since, limit: 200 });
    const real = items.filter(item => item.provider !== "mock" && Date.parse(item.createdAt) <= now);
    // Each mention is presented under its own provenance: a post shows its
    // permitted title, a comment its bounded excerpt, and an item not cleared
    // for display (or removed on Reddit) is not listed. Only items whose
    // provenance is permitted analytics count — the ticker match is derived.
    const mentions = real
      .flatMap(item => {
        const shown = analyticsAllowedFor(item.provider) ? presentSocialItem(item) : null;
        if (!shown || shown.previewOmitted === "deleted") return [];
        return [{
          subreddit: item.subreddit,
          kind: item.type === "comment" ? "comment" as const : "post" as const,
          excerpt: shown.title || shown.preview,
          isTruncated: shown.title ? false : shown.isTruncated,
          displayMode: shown.displayMode,
          score: item.score ?? null,
          url: shown.url,
        }];
      })
      .sort((a,b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))
      .slice(0, 2);
    // Provenance for the panel's tooltip: the window, who supplied the items,
    // how many real items were read and the newest one's post time. `score` is
    // Reddit's NET score as stored at fetch time — not an exact upvote count.
    const newest = real.reduce<string | null>(
      (max, item) => (!max || item.createdAt > max ? item.createdAt : max), null);
    return res.json({
      data: mentions,
      meta: {
        timeframe: "24h",
        window: { start: since, end: new Date(now).toISOString() },
        providers: [...new Set(real.map(item => item.provider))].sort(),
        itemsInWindow: real.length,
        newestItemAt: newest,
        score: "reddit_net_score_at_fetch",
      },
    });
  }),
);
