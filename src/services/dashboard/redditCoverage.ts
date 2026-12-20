import { Prisma } from "@prisma/client";

import { ACTIVE_REDDIT_COMMUNITIES } from "../../config/redditCommunities.js";
import { prisma } from "../../lib/prisma.js";
import { sharedResult } from "../../lib/sharedResult.js";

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
 * REAL stored item (active communities, mock and provider-less rows excluded —
 * the same rows the snapshots count):
 *
 *   none      nothing stored inside the window at all: the window is not
 *             covered, and a zero there is NOT a confirmed zero
 *   partial   content stops before the window's end by more than the caller's
 *             tolerance (its existing staleness threshold): data through X only
 *   complete  content reaches the window's end (within that tolerance)
 *
 * This judges INGESTED DATA ONLY. It does not decide whether Reddit itself was
 * quiet — nothing the API stores can — it says how far our copy reaches.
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

  const rows = await prisma.$queryRaw<{ newest: Date | null }[]>(Prisma.sql`
    SELECT max(n.newest) AS newest
      FROM unnest(ARRAY[${Prisma.join(communities)}]::text[]) AS c(sub)
      CROSS JOIN LATERAL (
        SELECT max(x.posted_at) AS newest FROM (
          (SELECT p.posted_at FROM social_posts p
            WHERE p.subreddit = c.sub AND p.posted_at <= now()
              AND p.provider IS NOT NULL AND p.provider <> 'mock'
            ORDER BY p.posted_at DESC LIMIT 1)
          UNION ALL
          (SELECT m.posted_at FROM social_comments m
            WHERE m.subreddit = c.sub AND m.posted_at <= now()
              AND m.provider IS NOT NULL AND m.provider <> 'mock'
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

/** Coverage of `[windowStart, windowEnd]`, reading the newest item (cached). */
export async function readRedditCoverage(params: {
  windowStart: string;
  windowEnd: string;
  toleranceSeconds: number;
}): Promise<RedditCoverage> {
  return classifyRedditCoverage({ newestItemAt: await newestRedditItemAt(), ...params });
}

/** "2026-12-17T18:06:45.000Z" → "2026-12-17 18:06 UTC" — for messages. */
export function utcMinute(iso: string): string {
  return iso.slice(0, 16).replace("T", " ") + " UTC";
}
