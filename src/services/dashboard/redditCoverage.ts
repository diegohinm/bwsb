import { Prisma } from "@prisma/client";

import { ACTIVE_REDDIT_COMMUNITIES } from "../../config/redditCommunities.js";
import { prisma } from "../../lib/prisma.js";
import { sharedResult } from "../../lib/sharedResult.js";
import { getRedditContentPolicy } from "../../config/redditContentPolicy.js";
import {
  analyticsEligibleProvenances,
  type AnalyticsExclusion,
} from "../social/redditContentPresentation.service.js";

/**
 * REDDIT SOURCE COVERAGE — did ingestion actually deliver content for the
 * window a dashboard number describes?
 *
 * The snapshots cannot answer that on their own. A worker that ran a minute ago
 * over a window holding NO stored content publishes a perfectly fresh snapshot
 * of zero: zero classified mentions, an empty ranking. "Fresh" there describes
 * the CALCULATION, not the data — and a zero computed over nothing is not a
 * measurement of Reddit being quiet. It is what a stalled ingestion looks like.
 *
 * Observed 2026-12-20: the newest stored r/wallstreetbets item was posted
 * 2026-12-17T18:06Z while every worker job reported success each minute; the
 * Market Pulse said "No classified ticker mentions on Reddit in the last 24h"
 * under a LIVE badge.
 *
 * So every window-based dashboard read carries this, judged against the newest
 * ELIGIBLE stored item (active communities; mock rows, provider-less rows and
 * rows whose provenance is not permitted analytics excluded — the same rows the
 * snapshots count):
 *
 *   none      nothing stored inside the window at all: the window is not
 *             covered, and a zero there is NOT a confirmed zero
 *   partial   content stops before the window's end by more than the caller's
 *             tolerance (its existing staleness threshold): data through X only
 *   complete  content reaches the window's end (within that tolerance)
 *
 * This judges INGESTED DATA ONLY. It does not decide whether Reddit itself was
 * quiet — nothing the API stores can — it says how far our copy reaches.
 *
 * Records stored inside the window but NOT counted because their provenance is
 * not permitted analytics are reported as `excluded`, and make a window that
 * would otherwise be complete `partial`: a statistic computed without them is
 * not a statistic over everything that was stored.
 */

export type RedditCoverageStatus = "complete" | "partial" | "none";

export interface RedditCoverage {
  status: RedditCoverageStatus;
  /** posted_at of the newest real stored item in the active communities. */
  newestItemAt: string | null;
  /** The window that was judged. */
  window: { start: string; end: string };
  /** Content older than `end − toleranceSeconds` makes the window partial. */
  toleranceSeconds: number;
  /**
   * How far the worker VERIFIED ingestion: the end of gap-free, fully paginated
   * sync pages of BOTH posts and comments (services/dashboard/tapeMomentum
   * `coverage`, recorded by refreshTickerStrip). Null = not verified at all.
   * Absent = not judged for this window (only the rolling 24h ranking is).
   */
  verifiedThrough?: string | null;
  /** Real items stored INSIDE the window, by kind. Absent when not read. */
  sample?: { posts: number; comments: number } | null;
  /**
   * Items stored inside the window and NOT counted: their provenance is not
   * permitted analytics (or is missing). Absent when not read.
   */
  excluded?: AnalyticsExclusion | null;
}

/**
 * Fold the worker's verified sync frontier (and the in-window sample) into a
 * coverage verdict. Pure — exported for tests.
 *
 * The newest-item test alone cannot see a hole: a fallback that stores a few
 * recent POSTS while comment ingestion fails makes the newest item recent and
 * the window look "complete". If the frontier is missing, or stops before the
 * window's end by more than the tolerance, the window is at best `partial`.
 * `none` stays `none` — nothing stored is still nothing stored.
 */
export function withIngestionEvidence(
  coverage: RedditCoverage,
  evidence: { verifiedThrough?: string | null; sample?: { posts: number; comments: number } | null },
): RedditCoverage {
  const out: RedditCoverage = { ...coverage };
  if (evidence.sample !== undefined) out.sample = evidence.sample;
  if (evidence.verifiedThrough === undefined) return out;

  out.verifiedThrough = evidence.verifiedThrough;
  const verified = evidence.verifiedThrough ? Date.parse(evidence.verifiedThrough) : NaN;
  const end = Date.parse(coverage.window.end);
  const unverified =
    !Number.isFinite(verified) ||
    (Number.isFinite(end) && verified < end - coverage.toleranceSeconds * 1000);
  if (unverified && out.status === "complete") out.status = "partial";
  return out;
}

/**
 * The reader-facing reason a window is partial, naming each gap that applies.
 * Null unless the status is `partial`.
 */
export function partialCoverageWarning(coverage: RedditCoverage | null | undefined): string | null {
  if (coverage?.status !== "partial") return null;
  const reasons: string[] = [];
  const end = Date.parse(coverage.window.end);
  const newest = coverage.newestItemAt ? Date.parse(coverage.newestItemAt) : NaN;
  if (coverage.newestItemAt && Number.isFinite(newest) && newest < end - coverage.toleranceSeconds * 1000) {
    reasons.push(`ingested Reddit content reaches only ${utcMinute(coverage.newestItemAt)}, before the end of the window`);
  }
  if (coverage.verifiedThrough === null) {
    reasons.push("no gap-free sync of posts and comments has been verified for this window");
  } else if (coverage.verifiedThrough) {
    const verified = Date.parse(coverage.verifiedThrough);
    if (Number.isFinite(verified) && verified < end - coverage.toleranceSeconds * 1000) {
      reasons.push(`ingestion is verified only through ${utcMinute(coverage.verifiedThrough)}`);
    }
  }
  if (coverage.sample) {
    reasons.push(`${coverage.sample.posts} post(s) and ${coverage.sample.comments} comment(s) are stored for the window`);
  }
  if (coverage.excluded && coverage.excluded.items > 0) {
    reasons.push(
      `${coverage.excluded.items} stored item(s) from sources not permitted for statistics ` +
        `(${coverage.excluded.provenances.join(", ")}) are not counted`,
    );
  }
  return reasons.length ? `Partial data: ${reasons.join("; ")}.` : "Partial data.";
}

/**
 * Real items stored inside `(start, end]` for the active communities, by kind.
 * Two counts over the `(subreddit, posted_at)` index range. Cached briefly per
 * window — the three Dashboard panels share one ranking request.
 */
async function countWindowSample(window: { start: string; end: string }) {
  const communities = [...ACTIVE_REDDIT_COMMUNITIES];
  if (communities.length === 0) return { posts: 0, comments: 0 };
  const scope = Prisma.join(communities);
  const start = new Date(window.start);
  const end = new Date(window.end);
  const eligible = analyticsEligibleProvenances();
  const rows = await prisma.$queryRaw<{ posts: number; comments: number }[]>(Prisma.sql`
    SELECT
      (SELECT count(*) FROM social_posts p
        WHERE p.subreddit IN (${scope}) AND p.posted_at > ${start} AND p.posted_at <= ${end}
          AND p.provider <> 'mock' AND p.provider = ANY(${eligible}::text[]))::int AS posts,
      (SELECT count(*) FROM social_comments m
        WHERE m.subreddit IN (${scope}) AND m.posted_at > ${start} AND m.posted_at <= ${end}
          AND m.provider <> 'mock' AND m.provider = ANY(${eligible}::text[]))::int AS comments`);
  return { posts: Number(rows[0]?.posts ?? 0), comments: Number(rows[0]?.comments ?? 0) };
}

const sampleCache = new Map<string, { at: number; value: Promise<{ posts: number; comments: number }> }>();

export function readWindowSample(window: { start: string; end: string }) {
  const key = `${window.start}|${window.end}|${getRedditContentPolicy().version}`;
  const now = Date.now();
  const hit = sampleCache.get(key);
  if (hit && now - hit.at < 30_000) return hit.value;
  const value = countWindowSample(window);
  sampleCache.clear(); // one window at a time is all the Dashboard asks for
  sampleCache.set(key, { at: now, value });
  value.catch(() => sampleCache.delete(key)); // a failure is never cached
  return value;
}

/** Pure — exported for tests. */
export function classifyRedditCoverage(params: {
  newestItemAt: string | null;
  windowStart: string;
  windowEnd: string;
  toleranceSeconds: number;
}): RedditCoverage {
  const { newestItemAt, windowStart, windowEnd, toleranceSeconds } = params;
  const base = {
    newestItemAt,
    window: { start: windowStart, end: windowEnd },
    toleranceSeconds,
  };
  const newest = newestItemAt ? Date.parse(newestItemAt) : NaN;
  const start = Date.parse(windowStart);
  const end = Date.parse(windowEnd);

  if (!Number.isFinite(newest) || !Number.isFinite(start) || newest < start) {
    return { status: "none", ...base };
  }
  if (Number.isFinite(end) && newest < end - toleranceSeconds * 1000) {
    return { status: "partial", ...base };
  }
  return { status: "complete", ...base };
}

/**
 * Newest real stored item across posts and comments of the active communities.
 *
 * One backward index probe per (community, table) on the
 * `(subreddit, posted_at desc)` indexes — `LIMIT 1` each, never an aggregate
 * over the table. Items dated in the future (clock skew) are ignored.
 */
async function readNewestRedditItemAt(): Promise<string | null> {
  const communities = [...ACTIVE_REDDIT_COMMUNITIES];
  if (communities.length === 0) return null;
  const eligible = analyticsEligibleProvenances();

  const rows = await prisma.$queryRaw<{ newest: Date | null }[]>(Prisma.sql`
    SELECT max(n.newest) AS newest
      FROM unnest(ARRAY[${Prisma.join(communities)}]::text[]) AS c(sub)
      CROSS JOIN LATERAL (
        SELECT max(x.posted_at) AS newest FROM (
          (SELECT p.posted_at FROM social_posts p
            WHERE p.subreddit = c.sub AND p.posted_at <= now()
              AND p.provider <> 'mock' AND p.provider = ANY(${eligible}::text[])
            ORDER BY p.posted_at DESC LIMIT 1)
          UNION ALL
          (SELECT m.posted_at FROM social_comments m
            WHERE m.subreddit = c.sub AND m.posted_at <= now()
              AND m.provider <> 'mock' AND m.provider = ANY(${eligible}::text[])
            ORDER BY m.posted_at DESC LIMIT 1)
        ) x
      ) n`);

  const newest = rows[0]?.newest;
  return newest ? new Date(newest).toISOString() : null;
}

/**
 * Shared, briefly cached: the dashboard asks from three panels at once and the
 * API pool is three connections. Thirty seconds is far below any tolerance the
 * classification uses, so the cache can never flip a verdict.
 */
export const newestRedditItemAt = sharedResult(readNewestRedditItemAt, 30_000);

/**
 * Items stored inside `(start, end]` for the active communities that are NOT
 * counted by any statistic: provenance missing, or not permitted analytics.
 * Mock rows are demo content, never coverage, and are left out as before.
 */
async function countWindowExcluded(window: { start: string; end: string }): Promise<AnalyticsExclusion> {
  const communities = [...ACTIVE_REDDIT_COMMUNITIES];
  if (communities.length === 0) return { items: 0, provenances: [] };
  const scope = Prisma.join(communities);
  const start = new Date(window.start);
  const end = new Date(window.end);
  const eligible = analyticsEligibleProvenances();
  const rows = await prisma.$queryRaw<{ provider: string; n: number }[]>(Prisma.sql`
    SELECT coalesce(x.provider, '<none>') AS provider, count(*)::int AS n FROM (
      SELECT p.provider FROM social_posts p
       WHERE p.subreddit IN (${scope}) AND p.posted_at > ${start} AND p.posted_at <= ${end}
         AND (p.provider IS NULL OR (p.provider <> 'mock' AND NOT (p.provider = ANY(${eligible}::text[]))))
      UNION ALL
      SELECT m.provider FROM social_comments m
       WHERE m.subreddit IN (${scope}) AND m.posted_at > ${start} AND m.posted_at <= ${end}
         AND (m.provider IS NULL OR (m.provider <> 'mock' AND NOT (m.provider = ANY(${eligible}::text[]))))
    ) x GROUP BY 1`);
  return {
    items: rows.reduce((sum, r) => sum + Number(r.n), 0),
    provenances: rows.map((r) => r.provider).sort(),
  };
}

const excludedCache = new Map<string, { at: number; value: Promise<AnalyticsExclusion> }>();

/** Cached like readWindowSample: the Dashboard panels share one window. */
export function readWindowExcluded(window: { start: string; end: string }): Promise<AnalyticsExclusion> {
  const key = `${window.start}|${window.end}|${getRedditContentPolicy().version}`;
  const now = Date.now();
  const hit = excludedCache.get(key);
  if (hit && now - hit.at < 30_000) return hit.value;
  const value = countWindowExcluded(window);
  excludedCache.clear();
  excludedCache.set(key, { at: now, value });
  value.catch(() => excludedCache.delete(key));
  return value;
}

/** Records not counted make an otherwise complete window partial. Pure — exported for tests. */
export function withExclusions(coverage: RedditCoverage, excluded: AnalyticsExclusion): RedditCoverage {
  const out: RedditCoverage = { ...coverage, excluded };
  if (excluded.items > 0 && out.status === "complete") out.status = "partial";
  return out;
}

/**
 * Coverage of `[windowStart, windowEnd]`: the newest eligible item (cached), and
 * what was stored in the window but not counted.
 */
export async function readRedditCoverage(params: {
  windowStart: string;
  windowEnd: string;
  toleranceSeconds: number;
}): Promise<RedditCoverage> {
  const [newestItemAt, excluded] = await Promise.all([
    newestRedditItemAt(),
    readWindowExcluded({ start: params.windowStart, end: params.windowEnd }),
  ]);
  return withExclusions(classifyRedditCoverage({ newestItemAt, ...params }), excluded);
}

/** "2026-12-17T18:06:45.000Z" → "2026-12-17 18:06 UTC" — for messages. */
export function utcMinute(iso: string): string {
  return iso.slice(0, 16).replace("T", " ") + " UTC";
}
