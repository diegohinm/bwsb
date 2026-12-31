import { effectiveCommunitiesFromQuery, isActiveCommunity } from "../config/redditCommunities.js";
import { Router } from "express";

import { ok, fail, asyncHandler } from "../lib/response.js";
import { requireInternalOrAdmin } from "../middleware/requireInternalOrAdmin.js";
import { sharedResult } from "../lib/sharedResult.js";
import {
  getSubredditPulse,
  getTickerSocialFeed,
  getSocialProviderStatus,
  getIngestionStatus,
  isPulseTimeframe,
  PULSE_TIMEFRAMES,
} from "../services/social/index.js";
import type {
  SocialContentType,
  SocialFeedSort,
  SocialSentiment,
} from "../services/social/index.js";
import {
  TRACKED_SUBREDDITS,
} from "../services/social/subreddits.js";
import { requireRedditAnalytics } from "../services/social/redditContentPresentation.service.js";

export const pulseRouter = Router();

const CONTENT_TYPES: SocialContentType[] = [
  "post",
  "comment",
  "screenshot",
  "link",
  "unknown",
];
const SENTIMENTS: SocialSentiment[] = ["positive", "neutral", "negative"];
const SORTS: SocialFeedSort[] = ["newest", "top", "most_comments", "highest_confidence"];

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" ? value : undefined;
}

/**
 * GET /api/pulse/subreddits?timeframe=1h|6h|24h|7d&q=&subreddits=a,b,c
 *
 * Public, read-only. Normalized cross-subreddit trend data rebuilt from stored
 * worker snapshots, with graceful mock fallback. Never exposes provider secrets.
 * `data.isMock` + `data.warning` tell the client when to badge demo data.
 *
 * `subreddits` is a comma-separated community filter (`r/` prefix and casing
 * tolerated). Unknown names are ignored rather than rejected, so a stale or
 * hand-edited URL degrades to a wider selection instead of a 400; a filter that
 * resolves to nothing means "all communities". Every figure in the response is
 * recomputed from the surviving set — this is a database narrowing, and can
 * never cause a provider/Mindcase call.
 */
pulseRouter.get(
  "/pulse/subreddits",
  // Pulse is statistics over the stored conversation; the items it embeds are
  // additionally presented one by one under the display policy.
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const raw = req.query.timeframe ?? "24h";
    if (!isPulseTimeframe(raw)) {
      return fail(
        res,
        `Unsupported timeframe. Use one of: ${PULSE_TIMEFRAMES.join(", ")}.`,
        400,
      );
    }
    const q = firstString(req.query.q)?.trim() || undefined;
    const subreddits = effectiveCommunitiesFromQuery(firstString(req.query.subreddits));
    const data = await getSubredditPulse({ timeframe: raw, q, subreddits });
    return ok(res, data);
  }),
);

/** GET /api/pulse/provider — active provider status (no secrets). */
pulseRouter.get(
  "/pulse/provider",
  asyncHandler(async (_req, res) => ok(res, await getSocialProviderStatus())),
);

/**
 * GET /api/tickers/:ticker/social
 *   ?timeframe=1h|6h|24h|7d
 *   &q= &type=all|post|comment|screenshot|link
 *   &sentiment=all|positive|neutral|negative
 *   &subreddit=all|wallstreetbets|... &sort=newest|top|most_comments|highest_confidence
 *
 * Public, read-only. Latest posts/comments for a ticker, classified server-side.
 */
pulseRouter.get(
  "/tickers/:ticker/social",
  // Selecting by ticker is the derived association itself.
  requireRedditAnalytics,
  asyncHandler(async (req, res) => {
    const ticker = req.params.ticker.toUpperCase();
    const raw = req.query.timeframe ?? "24h";
    if (!isPulseTimeframe(raw)) {
      return fail(
        res,
        `Unsupported timeframe. Use one of: ${PULSE_TIMEFRAMES.join(", ")}.`,
        400,
      );
    }

    const typeRaw = firstString(req.query.type);
    const sentimentRaw = firstString(req.query.sentiment);
    const sortRaw = firstString(req.query.sort);

    const type =
      typeRaw && (CONTENT_TYPES as string[]).includes(typeRaw)
        ? (typeRaw as SocialContentType)
        : "all";
    const sentiment =
      sentimentRaw && (SENTIMENTS as string[]).includes(sentimentRaw)
        ? (sentimentRaw as SocialSentiment)
        : "all";
    const sort =
      sortRaw && (SORTS as string[]).includes(sortRaw)
        ? (sortRaw as SocialFeedSort)
        : "newest";
    const subreddit = firstString(req.query.subreddit) || "all";
    const q = firstString(req.query.q)?.trim() || undefined;

    const data = await getTickerSocialFeed({
      ticker,
      timeframe: raw,
      q,
      type,
      sentiment,
      subreddit,
      sort,
    });
    return ok(res, data);
  }),
);

/**
 * About a dozen worker_runs/snapshot reads per call, so one result is shared
 * for 10s and concurrent callers wait on the read in flight — polling it can
 * never take the API's three pool connections away from user requests. Jobs
 * tick every 20s at the fastest, so the answer is never meaningfully old.
 */
const INGESTION_STATUS_TTL_MS = 10_000;
const ingestionStatus = sharedResult(getIngestionStatus, INGESTION_STATUS_TTL_MS);

/**
 * GET /api/ingestion/status — provider health + diagnostics for operators.
 * OPERATOR-ONLY in production (requireInternalOrAdmin: `x-admin-secret` or an
 * ADMIN_EMAILS session; 403 otherwise): it carries worker job names, recent
 * error messages and the configured providers. Never exposes API keys.
 */
pulseRouter.get(
  "/ingestion/status",
  requireInternalOrAdmin,
  asyncHandler(async (_req, res) => ok(res, await ingestionStatus())),
);

/** GET /api/pulse/meta — tracked subreddits + supported timeframes. */
pulseRouter.get("/pulse/meta", (_req, res) => {
  ok(res, { timeframes: PULSE_TIMEFRAMES, trackedSubreddits: TRACKED_SUBREDDITS.filter((s) => isActiveCommunity(s.name)) });
});
