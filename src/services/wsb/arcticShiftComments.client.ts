import { env } from "../../config/env.js";
import { getRedditDataConfig } from "../../config/redditDataConfig.js";
import { assertProviderCallsAllowed } from "../../config/serviceRole.js";
import { assertJobLeaseHeld, leaseAwareSignal, sleepUnderLease } from "../../lib/leaseFence.js";
import { describeNetworkError } from "../../providers/reddit/httpClient.js";

/**
 * LOW-LEVEL ARCTIC SHIFT COMMENT CLIENT.
 *
 * One place that knows how to talk to the free Reddit archive, so the bot
 * stream, the historical backfill, the coverage report and the parent-comment
 * recovery all pace themselves the same way and all handle its one
 * characteristic failure identically.
 *
 * THE FAILURE THAT MATTERS. Arctic Shift answers an impatient caller with HTTP
 * 422 and the body "Timeout. Maybe slow down a bit". That is not a permanent
 * error and must not be treated as one: the record exists, the server simply
 * declined to look for it right now. Every call here retries it with growing
 * backoff, and only a run of them is reported as a failure.
 *
 * VERIFIED AGAINST THE LIVE API (2026-12-01), not assumed:
 *   - /api/comments/search?author=&subreddit=&after=&before=&limit=&sort=
 *     returns an object with a `data` array of full comment objects
 *   - `limit` is 1..100; 250 is rejected outright
 *   - `after` and `before` are epoch SECONDS; `sort=asc` with a moving `after`
 *     pages forward
 *   - /api/comments/ids?ids=<comma separated> exists, returns the same shape,
 *     and answers an unknown id with an empty array rather than an error
 *   - there is NO aggregation endpoint: /api/comments/aggregate is a 404, so a
 *     month's volume has to be counted by paging it
 */

/** The API's own ceiling on a search page. Asking for more is an error. */
export const MAX_SEARCH_PAGE = 100;

/**
 * Ids per /api/comments/ids call. Reddit's own equivalent endpoint caps at 100
 * and the archive mirrors its shape; kept under that because the ids travel in
 * the query string.
 */
export const MAX_IDS_PER_CALL = 50;

/** One comment as the archive returns it. Every field read defensively. */
export interface ArcticShiftComment {
  id?: unknown;
  body?: unknown;
  author?: unknown;
  created_utc?: unknown;
  parent_id?: unknown;
  link_id?: unknown;
  permalink?: unknown;
  subreddit?: unknown;
  score?: unknown;
}

export interface ArcticShiftRequestStats {
  requests: number;
  retries: number;
  /** 422 "slow down" responses, which are paced through rather than failures. */
  throttles: number;
}

export function newRequestStats(): ArcticShiftRequestStats {
  return { requests: 0, retries: 0, throttles: 0 };
}

export class ArcticShiftThrottled extends Error {}

function isThrottle(status: number, body: string): boolean {
  return status === 422 && /slow down/i.test(body);
}

export async function sleep(ms: number): Promise<void> {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * GET one archive URL, retrying only the throttle.
 *
 * A 404, a 400 or malformed JSON is raised to the caller on the first try:
 * retrying a request the server understood and rejected only spends the budget
 * the throttle actually needs.
 */
async function getJson(
  url: string,
  stats: ArcticShiftRequestStats,
  maxAttempts = 5,
): Promise<ArcticShiftComment[]> {
  const baseDelay = Math.max(1_000, getRedditDataConfig().arcticShift.requestDelayMs);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // Worker-only, like every provider call; then: syncWsbBanbets is
    // exclusive, so once its lease is lost, stop paging.
    assertProviderCallsAllowed("Arctic Shift");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), env.WSB_BANBET_REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        // Losing the lease cancels the request in flight, too.
        signal: leaseAwareSignal(controller.signal),
        headers: { "User-Agent": env.REDDIT_USER_AGENT ?? "yolopulse/1.0" },
      });
      stats.requests += 1;
      const text = await res.text();

      if (isThrottle(res.status, text)) {
        stats.throttles += 1;
        if (attempt === maxAttempts) {
          throw new ArcticShiftThrottled(`arctic shift throttled after ${maxAttempts} attempts`);
        }
        stats.retries += 1;
        // Linear growth rather than doubling: the archive recovers in a couple
        // of seconds, and an exponential backoff would idle for minutes in the
        // middle of a long paged walk. Up to 25% jitter on top, so two callers
        // throttled together do not come back together. The wait ends as soon
        // as the lease is lost.
        await sleepUnderLease(Math.round(baseDelay * (attempt + 1) * (1 + 0.25 * Math.random())));
        continue;
      }

      if (!res.ok) throw new Error(`arctic shift ${res.status} at ${new URL(url).pathname}`);

      const body = JSON.parse(text) as { data?: unknown };
      if (!Array.isArray(body?.data)) throw new Error("Arctic Shift comments returned an invalid data envelope");
      return body.data as ArcticShiftComment[];
    } catch (err) {
      assertJobLeaseHeld();
      // Keep the REAL cause. Node's fetch reports every transport failure as
      // "fetch failed" and hides ECONNRESET / ENOTFOUND / "redirect count
      // exceeded" on `error.cause`; the run log must say which one it was.
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
        throw new Error(
          `arctic shift request to ${new URL(url).pathname} timed out after ${env.WSB_BANBET_REQUEST_TIMEOUT_MS}ms`,
          { cause: err },
        );
      }
      if (err instanceof TypeError && /fetch failed/i.test(err.message)) {
        throw new Error(`arctic shift request to ${new URL(url).pathname} failed: ${describeNetworkError(err)}`, {
          cause: err,
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new ArcticShiftThrottled("arctic shift throttled");
}

export interface SearchCommentsParams {
  author: string;
  subreddit?: string;
  /** Epoch seconds. Comments after this. */
  after?: number;
  /** Epoch seconds. Comments before this. */
  before?: number;
  limit?: number;
  sort?: "asc" | "desc";
}

/** One page of an author's comments. */
export async function searchComments(
  params: SearchCommentsParams,
  stats: ArcticShiftRequestStats,
): Promise<ArcticShiftComment[]> {
  const { baseUrl } = getRedditDataConfig().arcticShift;
  const query = new URLSearchParams({
    author: params.author,
    limit: String(Math.min(MAX_SEARCH_PAGE, Math.max(1, params.limit ?? MAX_SEARCH_PAGE))),
    sort: params.sort ?? "asc",
  });
  if (params.subreddit) query.set("subreddit", params.subreddit);
  if (params.after !== undefined) query.set("after", String(Math.floor(params.after)));
  if (params.before !== undefined) query.set("before", String(Math.floor(params.before)));
  return getJson(`${baseUrl}/api/comments/search?${query.toString()}`, stats);
}

/**
 * Comments by id, in batches.
 *
 * WHY BATCHED AND NOT ONE AT A TIME. Recovering the bettor behind a banbet
 * means fetching the comment the bot replied to, and there are over a thousand
 * of those. At one paced request each that is an hour of traffic against a free
 * service for data it will hand over fifty at a time.
 *
 * Ids may be given bare or `t1_`-prefixed; the archive wants them bare.
 */
export async function fetchCommentsByIds(
  ids: string[],
  stats: ArcticShiftRequestStats,
  options: { batchSize?: number; delayMs?: number } = {},
): Promise<Map<string, ArcticShiftComment>> {
  const { baseUrl, requestDelayMs } = getRedditDataConfig().arcticShift;
  const batchSize = Math.min(MAX_IDS_PER_CALL, Math.max(1, options.batchSize ?? MAX_IDS_PER_CALL));
  const delayMs = options.delayMs ?? requestDelayMs;

  const bare = Array.from(
    new Set(
      ids
        .map((id) => id.trim().replace(/^t1_/, ""))
        .filter((id) => /^[A-Za-z0-9_]{3,20}$/.test(id)),
    ),
  );

  const found = new Map<string, ArcticShiftComment>();
  for (let i = 0; i < bare.length; i += batchSize) {
    const batch = bare.slice(i, i + batchSize);
    const rows = await getJson(
      `${baseUrl}/api/comments/ids?ids=${encodeURIComponent(batch.join(","))}`,
      stats,
    );
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id.replace(/^t1_/, "") : null;
      if (id) found.set(id, row);
    }
    if (i + batchSize < bare.length) await sleep(delayMs);
  }
  return found;
}

/** `t1_abc` to `abc`; a `t3_` parent is the POST, not a parent comment. */
export function parentCommentIdFrom(parentId: unknown): string | null {
  const raw = typeof parentId === "string" ? parentId.trim() : "";
  if (!raw.startsWith("t1_")) return null;
  return raw.slice(3);
}

/** `t3_abc` to `abc`. */
export function postIdFrom(linkId: unknown): string | null {
  const raw = typeof linkId === "string" ? linkId.trim() : "";
  return raw.length > 0 ? raw.replace(/^t3_/, "") : null;
}
