import { effectiveCommunitiesFromQuery } from "../config/redditCommunities.js";
import { Router } from "express";

import { ok, fail, asyncHandler } from "../lib/response.js";
import { tickersRepository } from "../repositories/tickers.repository.js";
import { catalogTicker } from "../config/tickerCatalog.js";
import {
  isPulseTimeframe,
  PULSE_TIMEFRAME_MS,
} from "../services/social/socialData.types.js";
import {
  readMetricsMeta,
  readSentiment,
  readTrend,
} from "../repositories/tickerSocialMetrics.repository.js";
import {
  getSeries as getMentionSentimentSeries,
  isMentionRange,
  MENTION_RANGES,
} from "../services/tickers/tickerMentionSentiment.service.js";
import { mentionsRepository } from "../repositories/mentions.repository.js";
import { betsRepository } from "../repositories/bets.repository.js";
import { metricsRepository } from "../repositories/metrics.repository.js";
import { alertsRepository } from "../repositories/alerts.repository.js";
import { marketRepository } from "../repositories/market.repository.js";
import { backtestsRepository } from "../repositories/backtests.repository.js";
import {
  analyticsAllowedFor,
  presentContent,
  redditAnalyticsPermission,
  requireCompleteRedditAnalytics,
  requireRedditAnalytics,
  safeRedditLink,
  sendRedditUnavailable,
} from "../services/social/redditContentPresentation.service.js";

export const tickersRouter = Router();

/** The chart stays readable at four series; the API enforces it too. */
const MAX_TREND_SYMBOLS = 4;

/**
 * GET /api/tickers?sort=popular&timeframe=1h|6h|24h|7d&q= — tracked tickers.
 *
 * Default order is the alphabetical catalog, unchanged. `sort=popular` orders by
 * Reddit mentions inside the requested window, read from the newest
 * worker-written trending snapshot FOR THAT TIMEFRAME (the worker stores all
 * four), and adds `mention_count` — null when unmeasured, never a fabricated 0.
 * `q` filters on symbol or company name.
 *
 * Database reads only: no provider is contacted to serve this.
 */
tickersRouter.get(
  "/tickers",
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() || undefined : undefined;
    if (req.query.sort !== "popular") {
      return ok(res, await tickersRepository.listAll(q));
    }
    // The popular ordering IS a Reddit-derived ranking; the catalog above is not.
    const permission = await redditAnalyticsPermission();
    if (!permission.allowed) {
      return sendRedditUnavailable(res, "reddit_analytics_disabled", permission.reason ?? undefined);
    }

    // An unsupported window falls back to the default rather than 400-ing: a
    // stale link should show data, not an error.
    const raw = typeof req.query.timeframe === "string" ? req.query.timeframe : "24h";
    const timeframe = isPulseTimeframe(raw) ? raw : "24h";

    const [{ rows, snapshotAt }, sentiment, metricsMeta] = await Promise.all([
      tickersRepository.listPopular(q, timeframe),
      readSentiment(timeframe),
      readMetricsMeta(),
    ]);

    return res.json({
      // Sentiment is attached per row from the same window the mentions used, so
      // a Feel % bar can never describe a different period than the count beside it.
      data: rows.map((t) => ({
        ...t,
        sentiment: sentiment.get(t.ticker.toUpperCase()) ?? null,
      })),
      meta: {
        timeframe,
        updatedAt: snapshotAt,
        // No snapshot yet → the alphabetical catalog, and we say so.
        ranked: snapshotAt !== null,
        source: metricsMeta?.source ?? null,
        isMock: metricsMeta?.isMock ?? false,
      },
    });
  }),
);

/**
 * GET /api/tickers/mentions-trend?symbols=AAPL,NVDA&timeframe=24h
 *
 * Mention counts over time for up to four symbols, read from the worker's
 * pre-bucketed metrics. Resolution follows the window (1H→5m … 7D→6h) via the
 * shared rule in the metrics repository, so the API and the worker cannot
 * disagree about what a bucket means.
 *
 * Declared BEFORE `/tickers/:ticker` — otherwise Express would match
 * "mentions-trend" as a ticker symbol.
 *
 * Database reads only: toggling a ticker on the chart never reaches a provider.
 */
tickersRouter.get(
  "/tickers/mentions-trend",
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const rawTf = typeof req.query.timeframe === "string" ? req.query.timeframe : "24h";
    const timeframe = isPulseTimeframe(rawTf) ? rawTf : "24h";

    const raw = typeof req.query.symbols === "string" ? req.query.symbols : "";
    // Normalize, drop anything not shaped like a symbol, de-dupe, and cap at
    // four — the chart's readability limit is enforced server-side too, so a
    // hand-written URL cannot ask for fifty series.
    const symbols = [
      ...new Set(
        raw
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter((s) => /^[A-Z]{1,6}(\.[A-Z]{1,2})?$/.test(s)),
      ),
    ].slice(0, MAX_TREND_SYMBOLS);

    if (symbols.length === 0) {
      return res.json({
        data: [],
        meta: { timeframe, bucket: null, source: null, isMock: false, updatedAt: null },
      });
    }

    const [{ series, bucket, updatedAt }, metricsMeta] = await Promise.all([
      readTrend(symbols, timeframe),
      readMetricsMeta(),
    ]);

    return res.json({
      data: series,
      meta: {
        timeframe,
        bucket,
        source: metricsMeta?.source ?? null,
        isMock: metricsMeta?.isMock ?? false,
        updatedAt,
      },
    });
  }),
);

/** GET /api/tickers/:ticker — single ticker reference row. */
tickersRouter.get(
  "/tickers/:ticker",
  asyncHandler(async (req, res) => {
    const ticker = await tickersRepository.findByTicker(req.params.ticker.toUpperCase());
    if (!ticker) return fail(res, "Ticker not found", 404);
    return ok(res, ticker);
  }),
);

/** GET /api/tickers/:ticker/overview — aggregated ticker detail. */
tickersRouter.get(
  "/tickers/:ticker/overview",
  asyncHandler(async (req, res) => {
    const symbol = req.params.ticker.toUpperCase();

    // Social aggregates honour the workspace's window; everything derived from
    // market data (quote, beta, short interest) is time-independent and ignores
    // it — the social selector must not silently reinterpret a price.
    const rawTf = typeof req.query.timeframe === "string" ? req.query.timeframe : "24h";
    const socialTimeframe = isPulseTimeframe(rawTf) ? rawTf : "24h";
    const socialUntil = new Date();
    const socialSince = new Date(
      socialUntil.getTime() - PULSE_TIMEFRAME_MS[socialTimeframe],
    ).toISOString();

    // Resolve from the DB; fall back to the centralized catalog so well-known
    // symbols render a detail page even when the tickers table is unseeded.
    let ticker = null;
    try {
      ticker = await tickersRepository.findByTicker(symbol);
    } catch (err) {
      console.error(`findByTicker(${symbol}) failed:`, err);
    }
    ticker = ticker ?? catalogTicker(symbol);
    if (!ticker) return fail(res, "Ticker not found", 404);

    // Each aggregate source is best-effort: a slow/failing DB query degrades to
    // an empty section instead of 500-ing (and hanging) the whole page. The
    // section is then named in `unavailable_sections`, so a failure is never
    // presented as "no data".
    const unavailable: string[] = [];
    const safe = async <T>(section: string, p: Promise<T>, fallback: T): Promise<T> => {
      try {
        return await p;
      } catch (err) {
        console.error(`Ticker overview sub-query "${section}" failed for ${symbol}:`, err);
        unavailable.push(section);
        return fallback;
      }
    };

    // The Reddit-derived sections are WITHHELD — not queried at all — unless
    // analytics are permitted; market sections are served either way. Withheld
    // sections are named, so the page says why they are empty.
    //
    // A section computed RECORD BY RECORD from stored posts and comments counts
    // only permitted provenances and is served whenever analytics are on. A
    // section read from a legacy table with no per-record provenance cannot
    // exclude anything, so it is served only while the whole stored corpus is
    // permitted (`permission.complete`).
    const permission = await redditAnalyticsPermission();
    const withheld: string[] = [];
    const social = <T>(section: string, p: () => Promise<T>, fallback: T, perRecord = false): Promise<T> => {
      if (permission.allowed && (perRecord || permission.complete)) return safe(section, p(), fallback);
      withheld.push(section);
      return Promise.resolve(fallback);
    };

    const [
      market,
      metrics,
      stanceSplit,
      positioning,
      pump,
      narratives,
      dd,
      daily,
      alerts,
      shortInterest,
      catalysts,
    ] = await Promise.all([
      safe("market", marketRepository.latestSnapshot(symbol), null),
      social("metrics", () => metricsRepository.latest5mForTicker(symbol), null),
      social("stance_split", () => mentionsRepository.stanceSplit(symbol, socialSince), [] as unknown[]),
      social("positioning", () => metricsRepository.positioningForTicker(symbol), null),
      social("pump_coordination", () => metricsRepository.pumpForTicker(symbol), null),
      social("narratives", () => tickersRepository.narratives(symbol), [] as unknown[]),
      social("dd_quality", () => tickersRepository.ddQuality(symbol), [] as unknown[]),
      // The SAME window as every other social aggregate here: only items posted
      // inside [socialSince, socialUntil], bucketed by UTC day.
      social(
        "mentions_over_time",
        () => tickersRepository.dailyMetrics(symbol, { since: new Date(socialSince), until: socialUntil }),
        [] as unknown[],
        true,
      ),
      social("alerts", () => alertsRepository.forTicker(symbol), [] as unknown[]),
      safe("short_interest", marketRepository.shortInterest(symbol), null),
      safe("catalysts", marketRepository.catalystsForTicker(symbol), [] as unknown[]),
    ]);
    // What the per-record sections did NOT count, so the page can say the
    // window is partial instead of presenting it as complete.
    const excluded = permission.allowed
      ? await safe(
          "mentions_coverage",
          tickersRepository.excludedMentions(symbol, { since: new Date(socialSince), until: socialUntil }),
          null,
        )
      : null;

    return ok(res, {
      ticker,
      market,
      metrics,
      stance_split: stanceSplit,
      positioning,
      pump_coordination: pump,
      narratives,
      dd_quality: dd,
      mentions_over_time: daily,
      // Contract for every windowed social field above (stance_split,
      // mentions_over_time): items posted inside [since, until]. Daily buckets
      // are UTC days; the first and last may be partial days — they count only
      // the window's share of the day, nothing outside it.
      social_window: {
        timeframe: socialTimeframe,
        since: socialSince,
        until: socialUntil.toISOString(),
        bucket: "utc_day",
        // Records in the window mentioning the ticker and NOT counted (provider
        // not permitted analytics). Null when not read.
        excluded,
      },
      alerts,
      short_interest: shortInterest,
      catalysts,
      // Sections whose query failed and were served empty. [] when all loaded.
      unavailable_sections: [...unavailable, ...withheld],
      // Sections not served: analytics not permitted at all, or (partial)
      // read from a legacy table that cannot exclude the records not permitted.
      withheld_sections: withheld.length > 0
        ? { reason: permission.allowed ? "reddit_analytics_partial" : "reddit_analytics_disabled", sections: withheld }
        : null,
      disclaimer: "Signals are informational only, not investment advice.",
    });
  }),
);

/**
 * GET /api/tickers/:ticker/reddit-mention-sentiment?range=24h&subreddits=a,b
 *
 * The Mention & Sentiment Pulse series: one bucket per interval with the
 * bullish/neutral/bearish split, unique authors, post/comment mix and the
 * same-hour historical average, plus a window summary.
 *
 * Reads stored Reddit content through Prisma. An unsupported range falls back to
 * 24h and unknown communities are dropped, so a hand-edited URL degrades instead
 * of erroring. No provider call happens here — hovering a bar or toggling a
 * community never leaves the database.
 */
tickersRouter.get(
  "/tickers/:ticker/reddit-mention-sentiment",
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const range = isMentionRange(req.query.range) ? req.query.range : "24h";
    const subreddits = effectiveCommunitiesFromQuery(typeof req.query.subreddits === "string" ? req.query.subreddits : null);
    const data = await getMentionSentimentSeries({
      ticker: req.params.ticker.toUpperCase(),
      range,
      subreddits,
    });
    return res.json({ success: true, data, meta: { ranges: MENTION_RANGES } });
  }),
);

/** Page size for `/tickers/:ticker/mentions`; the old fixed size is the cap. */
const MENTIONS_PAGE_MAX = 100;

/** A non-negative integer query value, or `fallback` when absent. NaN when invalid. */
function intQuery(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return Number.NaN;
  return Number(value);
}

/**
 * GET /api/tickers/:ticker/mentions?limit=100&offset=0 — mentions joined to
 * their posts, newest first.
 *
 * `limit` is 1–100 (default 100, the size this route always returned) and
 * `offset` skips that many rows. A malformed value is a 400, not a silently
 * different page. `meta.has_more` says whether another page exists.
 */
tickersRouter.get(
  "/tickers/:ticker/mentions",
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const limit = intQuery(req.query.limit, MENTIONS_PAGE_MAX);
    const offset = intQuery(req.query.offset, 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > MENTIONS_PAGE_MAX) {
      return fail(res, `limit must be an integer from 1 to ${MENTIONS_PAGE_MAX}`);
    }
    if (!Number.isInteger(offset) || offset < 0) {
      return fail(res, "offset must be a non-negative integer");
    }
    // One extra row says whether a next page exists without a COUNT(*).
    const rows = await mentionsRepository.withPostForTicker(req.params.ticker.toUpperCase(), {
      limit: limit + 1,
      offset,
    });
    // Built field by field from an allowlist: each title is presented under the
    // provenance its post was stored from, the link validated. A mention whose
    // post is not cleared for display, or not permitted analytics, is omitted.
    const data = rows.slice(0, limit).flatMap((r) => {
      const sources = Array.isArray(r.sources) ? (r.sources as string[]) : [];
      if (!analyticsAllowedFor(sources)) return [];
      const shown = presentContent({ kind: "post", provenance: sources, title: r.title as string | null });
      if (!shown) return [];
      return [{
        id: r.id,
        ticker: r.ticker,
        reddit_post_id: r.reddit_post_id,
        pump_language_score: r.pump_language_score,
        narrative_type: r.narrative_type,
        created_at: r.created_at,
        subreddit: r.subreddit,
        score: r.score,
        num_comments: r.num_comments,
        reddit_created_at: r.reddit_created_at,
        title: shown.title,
        permalink: safeRedditLink(r.permalink as string | null),
        display_mode: shown.displayMode,
      }];
    });
    return res.json({
      data,
      meta: { limit, offset, has_more: rows.length > limit },
    });
  }),
);

/** GET /api/tickers/:ticker/bets — structured bets for a ticker. */
tickersRouter.get(
  "/tickers/:ticker/bets",
  // Legacy tables with no per-record provenance: all-or-nothing.
  requireCompleteRedditAnalytics,
  asyncHandler(async (req, res) =>
    ok(res, await betsRepository.forTicker(req.params.ticker.toUpperCase())),
  ),
);

/** GET /api/tickers/:ticker/positioning — latest positioning index. */
tickersRouter.get(
  "/tickers/:ticker/positioning",
  // Legacy tables with no per-record provenance: all-or-nothing.
  requireCompleteRedditAnalytics,
  asyncHandler(async (req, res) =>
    ok(res, await metricsRepository.positioningForTicker(req.params.ticker.toUpperCase())),
  ),
);

/** GET /api/tickers/:ticker/alerts — alerts for a ticker. */
tickersRouter.get(
  "/tickers/:ticker/alerts",
  // Legacy tables with no per-record provenance: all-or-nothing.
  requireCompleteRedditAnalytics,
  asyncHandler(async (req, res) =>
    ok(res, await alertsRepository.forTicker(req.params.ticker.toUpperCase())),
  ),
);

/** GET /api/tickers/:ticker/narratives — narrative events + transitions. */
tickersRouter.get(
  "/tickers/:ticker/narratives",
  // Legacy tables with no per-record provenance: all-or-nothing.
  requireCompleteRedditAnalytics,
  asyncHandler(async (req, res) =>
    ok(res, await metricsRepository.narrativesForTicker(req.params.ticker.toUpperCase())),
  ),
);

/** GET /api/tickers/:ticker/backtests — backtest runs (baseline sample). */
tickersRouter.get(
  "/tickers/:ticker/backtests",
  asyncHandler(async (_req, res) => ok(res, await backtestsRepository.listRuns(10))),
);
