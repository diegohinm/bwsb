import { createHash } from "node:crypto";

import { canonicalRedditUrl, normalizeFlair } from "../redditPermalink.js";

import { env } from "../../../config/env.js";
import { assertProviderCallsAllowed } from "../../../config/serviceRole.js";
import { backoffDelayMs, isRetryableAfterAmbiguousFailure } from "../../../lib/backoff.js";
import { assertJobLeaseHeld, leaseAwareSignal, sleepUnderLease } from "../../../lib/leaseFence.js";
import { assertCommunityIsActive } from "../../reddit/redditRuntimeConfig.js";
import { resolveEffectiveRedditCommunities } from "../../../config/redditCommunities.js";
import { classifySocialItem } from "../socialClassifier.service.js";
import { extractTickersFrom } from "../tickerExtractor.service.js";
import { extractValidationMessage } from "../../../providers/reddit/mindcaseRedditRequest.js";
import { sanitizeText } from "../../../providers/reddit/providerErrors.js";
import {
  assemblePulseResponse,
  assembleTickerFeed,
  type ResponseMeta,
} from "../socialData.assemble.js";
import type { SocialDataProvider } from "../socialData.provider.js";
import type {
  PulseTimeframe,
  SocialContentType,
  SocialFeedSort,
  SocialPostItem,
  SocialProviderStatus,
  SocialSentiment,
  SubredditPulseResponse,
  TickerSocialFeedResponse,
} from "../socialData.types.js";

/**
 * Mindcase (https://mindcase.co) social data provider. First real upstream.
 *
 * IMPORTANT
 *  - Only the BACKEND ever calls Mindcase. The API key is read from env here and
 *    is never returned to the client.
 *  - Mindcase's Reddit APIs run as async jobs: POST `/agents/reddit/posts/run`
 *    (Bearer auth) starts a job, results are polled from `/jobs/{id}/results`.
 *    The exact paths/field names below are based on Mindcase's documented Reddit
 *    skill; if your account's docs differ, adjust ONLY the constants + `mapItem`
 *    in this file — nothing else in the app knows Mindcase specifics.
 *  - RATE LIMITS. Mindcase is metered and answers 429 when pushed. Everything
 *    that touches the network here is bounded by env (see config/env.ts):
 *      MINDCASE_MAX_CONCURRENCY  how many subreddits at once      (default 2)
 *      MINDCASE_POLL_INTERVAL_MS delay between result polls        (default 3000)
 *      MINDCASE_MAX_POLLS        max result polls per job          (default 10)
 *      MINDCASE_MAX_RETRIES      retries after a 429/5xx           (default 3)
 *    A 429 honours `Retry-After` when present, otherwise backs off
 *    exponentially (2s → 4s → 8s) and finally raises MindcaseRateLimitError.
 *  - When the key/base URL are missing the provider reports `misconfigured` (it
 *    never throws on status). On a request failure the service layer serves
 *    stale cache or mock data — see services/social/index.ts.
 */

/** Raised when a live fetch is attempted without full configuration. */
export class MindcaseNotConfiguredError extends Error {
  constructor() {
    super("Mindcase is not configured (missing MINDCASE_API_KEY or MINDCASE_BASE_URL).");
    this.name = "MindcaseNotConfiguredError";
  }
}

/**
 * Raised when Mindcase keeps answering 429 after every allowed retry. A
 * CONTROLLED error: the service layer catches it and serves stale cache (or
 * labeled demo data) instead of failing the request.
 */
export class MindcaseRateLimitError extends Error {
  readonly status = 429;
  constructor(path: string) {
    super(`Mindcase rate limit reached for path ${redactPath(path)}`);
    this.name = "MindcaseRateLimitError";
  }
}

/** Raised when a job never produced results inside the poll budget. */
export class MindcaseJobTimeoutError extends Error {
  constructor(polls: number) {
    super(`Mindcase job did not complete within ${polls} result poll(s).`);
    this.name = "MindcaseJobTimeoutError";
  }
}

const REQUEST_TIMEOUT_MS = 12_000;
const MAX_RESULTS_PER_SUBREDDIT = 50;

/** The agent rejects 0 and will not return more than 100 in one run. */
function clampRows(value: number): number {
  return Math.max(1, Math.min(100, Math.trunc(value)));
}
/** Backoff after a 429/5xx when the response carries no Retry-After header. */
const BACKOFF_BASE_MS = 2_000;
/** Never sleep longer than this on a single backoff, whatever Retry-After says. */
const MAX_BACKOFF_MS = 30_000;

/** Anonymize an author — we never store or expose raw Reddit usernames. */
function hashAuthor(author: string | undefined): string | undefined {
  if (!author) return undefined;
  return `anon_${createHash("sha256").update(author).digest("hex").slice(0, 12)}`;
}

/** Loosely-typed Mindcase Reddit record — field names vary, so read defensively. */
type MindcaseRecord = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function numOf(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  return undefined;
}

export class MindcaseSocialDataProvider implements SocialDataProvider {
  readonly name = "mindcase" as const;

  private get apiKey(): string | undefined {
    return env.MINDCASE_API_KEY;
  }
  private get baseUrl(): string | undefined {
    return env.MINDCASE_BASE_URL?.replace(/\/+$/, "");
  }
  private get configured(): boolean {
    return Boolean(this.apiKey && this.baseUrl);
  }

  async getStatus(): Promise<SocialProviderStatus> {
    const updatedAt = new Date().toISOString();
    if (!this.configured) {
      const missing = !this.apiKey ? "MINDCASE_API_KEY" : "MINDCASE_BASE_URL";
      return {
        provider: "mindcase",
        status: "misconfigured",
        source: "mindcase",
        networkAccess: false,
        message: `${missing} is not set — falling back to demo data.`,
        updatedAt,
      };
    }
    return {
      provider: "mindcase",
      status: "ready",
      source: "mindcase",
      networkAccess: true,
      message: "Mindcase provider active.",
      updatedAt,
    };
  }

  async getSubredditPulse(params: {
    timeframe: PulseTimeframe;
    q?: string;
    subreddits?: string[];
  }): Promise<SubredditPulseResponse> {
    if (!this.configured) throw new MindcaseNotConfiguredError();
    // ACTIVE, not tracked. This defaulted to every tracked subreddit, which is
    // a second path by which a caller that named none would have bought
    // r/options — the guard in fetchSubredditPosts would now refuse it, but
    // throwing on a normal call is not the behaviour we want either.
    const subs = resolveEffectiveRedditCommunities(params.subreddits);
    const sweep = await this.fetchManySubreddits(subs, params.q);
    assertUsable(sweep);
    return assemblePulseResponse(
      sweep.items,
      params.timeframe,
      params.q,
      this.meta(partialWarning(sweep)),
      params.subreddits,
    );
  }

  async getTickerSocialFeed(params: {
    ticker: string;
    timeframe: PulseTimeframe;
    q?: string;
    type?: SocialContentType | "all";
    sentiment?: SocialSentiment | "all";
    subreddit?: string | "all";
    sort?: SocialFeedSort;
  }): Promise<TickerSocialFeedResponse> {
    if (!this.configured) throw new MindcaseNotConfiguredError();
    // Scope to a single subreddit when the caller asked for one, else sweep all.
    const subs = resolveEffectiveRedditCommunities(
      params.subreddit && params.subreddit !== "all" ? [params.subreddit] : null,
    );
    // Search each community for the ticker cashtag.
    const sweep = await this.fetchManySubreddits(subs, `$${params.ticker}`);
    assertUsable(sweep);
    return assembleTickerFeed(sweep.items, params, this.meta(partialWarning(sweep)));
  }

  /**
   * Raw normalized items for the INGESTION WORKER.
   *
   * The worker persists these into social_posts/social_comments and computes the
   * pulse itself, so the aggregation is stored rather than recomputed per
   * request. Returns partial results plus which subreddits failed — a rate-limited
   * community never invalidates the ones that answered.
   */
  async fetchItems(params: {
    subreddits?: string[];
    keyword?: string;
    /**
     * Rows to buy per subreddit. THE ONLY COST LEVER THIS AGENT EXPOSES — it
     * takes `{ urls, maxResults }` and nothing else, so there is no way to ask
     * for "only what changed". Omitting it falls back to the legacy constant,
     * which is what the scheduled sweep used to pay for every ten minutes.
     */
    maxResults?: number;
  }): Promise<SweepResult> {
    if (!this.configured) throw new MindcaseNotConfiguredError();
    // NO LOCAL DEFAULT. An omitted list used to fall back to
    // `redditConfig.subreddits` — all five communities — which is how a caller
    // that simply forgot to pass one ended up buying r/options. The caller must
    // now say what it wants, and every entry is checked against the runtime
    // config before a request leaves (see fetchSubredditPosts).
    const subs = params.subreddits?.length ? params.subreddits : [];
    if (subs.length === 0) {
      throw new Error(
        "Mindcase blocked: fetchItems requires an explicit community list. " +
          "There is deliberately no default — see config/redditCommunities.ts.",
      );
    }
    return this.fetchManySubreddits(subs, params.keyword, params.maxResults);
  }

  /**
   * Comments for ONE thread.
   *
   * Scoped to a thread rather than the whole subreddit because the bill is per
   * row: a subreddit-wide comment sweep returns whatever the crawler finds
   * across every thread, most of it from conversations nobody is reading. The
   * megathread is where the value is, and asking for it by URL is what keeps a
   * one-minute cadence affordable.
   */
  async fetchThreadComments(params: {
    subreddit: string;
    /** Reddit's bare post id, e.g. `1vi969l`. */
    threadId: string;
    maxResults: number;
  }): Promise<SocialPostItem[]> {
    if (!this.configured) throw new MindcaseNotConfiguredError();

    const subreddit = params.subreddit.replace(/^r\//i, "").toLowerCase();
    assertCommunityIsActive(subreddit);
    console.log(`[reddit/comments] community=${subreddit} thread=${params.threadId}`);

    const url = `https://www.reddit.com/r/${subreddit}/comments/${params.threadId}/`;

    const run = await this.request<MindcaseRecord>("POST", "/agents/reddit/comments/run", {
      params: { urls: url, maxResults: params.maxResults },
    });

    let records = extractRecords(run);
    if (records.length === 0) {
      const jobId =
        str(run.jobId) ?? str(run.job_id) ?? str(run.id) ?? str((run.data as MindcaseRecord)?.id);
      records = jobId ? await this.pollJob(jobId) : [];
    }

    const items: SocialPostItem[] = [];
    for (const record of records) {
      const item = this.mapItem(record, subreddit);
      // A comments job knows its parent even when the record omits it, and the
      // parent is what lets a comment inherit the thread's Daily/Tomorrow type.
      if (item) items.push({ ...item, type: "comment", postExternalId: params.threadId });
    }
    return items;
  }

  private meta(warning?: string): ResponseMeta {
    return {
      provider: "mindcase",
      source: "mindcase",
      isMock: false,
      updatedAt: new Date().toISOString(),
      ...(warning ? { warning } : {}),
    };
  }

  /**
   * Fetch posts for many subreddits through a concurrency-limited queue.
   *
   * NEVER `Promise.all(subs.map(...))` — that opens one Mindcase job per
   * subreddit at once and is exactly what earns a 429. At most
   * MINDCASE_MAX_CONCURRENCY (default 2) workers pull from a shared cursor, so
   * the upstream sees a steady trickle regardless of how many subreddits are
   * tracked.
   *
   * PARTIAL FAILURE: one subreddit failing never sinks the sweep. Failures are
   * collected and reported to the caller, which turns them into a `warning` on
   * an otherwise valid response.
   */
  private async fetchManySubreddits(
    subs: string[],
    keyword?: string,
    maxResults?: number,
  ): Promise<SweepResult> {
    const items: SocialPostItem[] = [];
    const failed: string[] = [];
    let rateLimited = false;
    let cursor = 0;

    const workerCount = Math.max(1, Math.min(env.MINDCASE_MAX_CONCURRENCY, subs.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < subs.length) {
        const sub = subs[cursor++];
        try {
          const records = await this.fetchSubredditPosts(sub, keyword, maxResults);
          for (const r of records) {
            const item = this.mapItem(r, sub);
            if (item) items.push(item);
          }
        } catch (err) {
          failed.push(sub);
          if (isRateLimit(err)) rateLimited = true;
          console.error(`Mindcase: subreddit "${sub}" fetch failed:`, sanitizeErr(err));
        }
      }
    });
    await Promise.all(workers);

    return { items, failed, rateLimited, attempted: subs.length };
  }

  /** Run the Reddit-posts job for one subreddit and return raw records. */
  private async fetchSubredditPosts(
    subreddit: string,
    keyword?: string,
    maxResults?: number,
  ): Promise<MindcaseRecord[]> {
    // THE LAST LINE BEFORE MONEY IS SPENT. Deliberately here, inside the client,
    // rather than in the job that calls it: the failure this exists for is a
    // BUGGY CALLER — legacy code, a revived helper, a hardcoded string in a
    // script. A guard in the caller cannot catch a caller that skips it.
    assertCommunityIsActive(subreddit);
    console.log(`[reddit/posts] community=${subreddit}`);

    const body = {
      params: {
        // `/new/` rather than the subreddit root: the root serves "hot", which
        // re-ranks old threads to the top and bills us for them again. Newest-
        // first is the only ordering under which "stop at the first id I already
        // have" is a sound boundary.
        urls: `https://www.reddit.com/r/${subreddit}/new/`,
        ...(keyword ? { keyword } : {}),
        maxResults: clampRows(maxResults ?? MAX_RESULTS_PER_SUBREDDIT),
      },
    };

    const run = await this.request<MindcaseRecord>(
      "POST",
      "/agents/reddit/posts/run",
      body,
    );

    // Some jobs return data inline; otherwise poll for the job id's results.
    const inline = extractRecords(run);
    if (inline.length) return inline;

    const jobId =
      str(run.jobId) ?? str(run.job_id) ?? str(run.id) ?? str((run.data as MindcaseRecord)?.id);
    if (!jobId) return [];

    return this.pollJob(jobId);
  }

  /**
   * Poll `/jobs/{id}/results` until the job completes or the poll budget runs
   * out. At most MINDCASE_MAX_POLLS attempts, with at least
   * MINDCASE_POLL_INTERVAL_MS (default 3s) of sleep BETWEEN polls — tight
   * polling of this endpoint is what produced the original 429 storm.
   *
   * Throws MindcaseJobTimeoutError when the job never becomes ready. That is a
   * controlled failure for one subreddit: the sweep catches it and carries on.
   */
  private async pollJob(jobId: string): Promise<MindcaseRecord[]> {
    const maxPolls = env.MINDCASE_MAX_POLLS;
    for (let attempt = 1; attempt <= maxPolls; attempt += 1) {
      const res = await this.request<MindcaseRecord>("GET", `/jobs/${jobId}/results`);
      const status = str(res.status)?.toLowerCase();
      const records = extractRecords(res);
      if (status === "completed" || status === "succeeded" || records.length) {
        return records;
      }
      if (status === "failed" || status === "error") return [];
      // Don't sleep after the final attempt — there is nothing left to wait for.
      // The wait ends early if the job's lease is lost (lib/leaseFence.ts).
      if (attempt < maxPolls) await sleepUnderLease(env.MINDCASE_POLL_INTERVAL_MS);
    }
    throw new MindcaseJobTimeoutError(maxPolls);
  }

  /** Normalize a Mindcase record into our SocialPostItem, classifying it. */
  private mapItem(r: MindcaseRecord, subreddit: string): SocialPostItem | null {
    const isComment = "commentText" in r || "comment" in r;
    const title = str(r.title);
    const text = str(r.text) ?? str(r.commentText) ?? str(r.body) ?? str(r.selftext);
    // `redditUrl` is what this provider actually returns. The other three were
    // guesses that never matched, which is why 1,522 of 1,527 stored posts had
    // no permalink and the feed could not offer "Open on Reddit" at all.
    const rawUrl =
      str(r.redditUrl) ?? str(r.postUrl) ?? str(r.url) ?? str(r.link) ?? str(r.permalink);
    const url = canonicalRedditUrl(rawUrl) ?? undefined;
    // An article or image the post links OUT to. Kept apart from the thread's
    // own permalink so the Reddit action can never point at a third-party page.
    const externalLink = str(r.externalLink);
    const redditId = str(r.redditId) ?? str(r.name);
    const media = r.media ?? r.image ?? r.thumbnail;
    const hasMedia =
      (Array.isArray(media) && media.length > 0) || typeof media === "string";
    const createdAt =
      str(r.posted) ??
      str(r.createdAt) ??
      str(r.created_utc) ??
      new Date().toISOString();

    if (!title && !text) return null;

    const flair =
      normalizeFlair(str(r.flair) ?? str(r.linkFlairText) ?? str(r.link_flair_text)) ?? undefined;
    const cls = classifySocialItem({
      title,
      text,
      flair,
      url,
      isComment,
      hasMedia,
    });
    const tickers = extractTickersFrom(title, text);
    const id =
      str(r.postId) ?? str(r.id) ?? `mc_${createHash("sha256").update(`${subreddit}:${title ?? text ?? url}`).digest("hex").slice(0, 16)}`;

    return {
      id,
      provider: "mindcase",
      source: "mindcase",
      subreddit,
      type: cls.contentType,
      title,
      text,
      url,
      authorHash: hashAuthor(str(r.author) ?? str(r.username)),
      score: numOf(r.score) ?? numOf(r.upvotes),
      numComments: numOf(r.comments) ?? numOf(r.numComments) ?? numOf(r.commentCount),
      createdAt,
      tickers,
      sentiment: cls.sentiment,
      stance: cls.stance,
      confidence: cls.confidence,
      isScreenshot: cls.isScreenshot,
      ...(flair ? { flair } : {}),
      ...(redditId ? { redditId } : {}),
      ...(externalLink ? { externalLink } : {}),
    };
  }

  /**
   * HTTP with Bearer auth, a per-attempt timeout, and rate-limit aware retries.
   *
   * 429 handling (MINDCASE_MAX_RETRIES attempts, default 3):
   *   - honour `Retry-After` (seconds or HTTP-date) when the header is present;
   *   - otherwise back off exponentially: 2s → 4s → 8s;
   *   - after the last retry raise MindcaseRateLimitError so callers can serve
   *     stale cache instead of an error.
   * 5xx and network/timeout errors use the same backoff ladder — for GETs
   * only. After a POST to /agents/.../run they are ambiguous (the job may exist
   * and be billed), so they fail at once and the next scheduled run tries again.
   * Other 4xx are never retried: the request itself is wrong.
   *
   * The Authorization header is never logged: only method, redacted path and
   * status appear in messages, and sanitizeErr strips any stray Bearer token.
   *
   * Inside an exclusive worker job, EVERY attempt re-checks the job's lease, the
   * request carries the lease signal (losing it cancels the request in flight)
   * and backoff waits end as soon as it is lost — a run that lost its lease
   * never retries into a request the new holder makes too (lib/leaseFence.ts).
   */
  private async request<T = MindcaseRecord>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    // Hard process boundary: only the ingestion worker may reach Mindcase.
    assertProviderCallsAllowed("Mindcase");

    const url = `${this.baseUrl}${path}`;
    const maxRetries = env.MINDCASE_MAX_RETRIES;
    const retryAmbiguous = isRetryableAfterAmbiguousFailure(method);
    let lastErr: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      // Before every attempt: the lease may have gone during the last one or
      // its backoff.
      assertJobLeaseHeld();
      const isLastAttempt = attempt === maxRetries;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method,
          signal: leaseAwareSignal(controller.signal),
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });

        if (res.status === 429) {
          // Log the path only — never the key, never the full URL.
          console.warn(`Mindcase rate limit reached for path ${redactPath(path)}`);
          if (isLastAttempt) throw new MindcaseRateLimitError(path);
          await sleepUnderLease(retryAfterMs(res.headers.get("retry-after"), attempt));
          continue;
        }

        if (!res.ok) {
          // 5xx is transient and worth the same backoff; other 4xx are not.
          if (res.status >= 500 && !isLastAttempt && retryAmbiguous) {
            lastErr = new Error(`Mindcase ${method} ${redactPath(path)} -> ${res.status}`);
            await sleepUnderLease(backoffMs(attempt));
            continue;
          }
          // A 422 names the field the agent refused. Without it the cursor
          // only ever said "-> 422" — for every thread-comments call since
          // 2026-11-26 — and nobody could tell which part of the payload was
          // wrong. One sanitized, bounded line; no alternative payload is sent.
          const detail = res.status === 422 ? await validationDetail(res, this.apiKey) : null;
          throw new MindcaseHttpError(
            `Mindcase ${method} ${redactPath(path)} -> ${res.status}${detail ? `: ${detail}` : ""}`,
          );
        }

        return (await res.json()) as T;
      } catch (err) {
        // A lost lease ends the request for good: a fetch it cancelled is not a
        // timeout to retry, and a backoff it cut short is not a failure.
        assertJobLeaseHeld();
        // Final: a rate-limit error already exhausted its own retries, and an
        // HTTP error was classified above.
        if (err instanceof MindcaseRateLimitError || err instanceof MindcaseHttpError) throw err;
        // Timeout / network error.
        lastErr = err;
        if (!isLastAttempt && retryAmbiguous) {
          await sleepUnderLease(backoffMs(attempt));
          continue;
        }
        throw err instanceof Error ? err : new Error("Mindcase request failed");
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("Mindcase request failed");
  }
}

/** Outcome of one bounded sweep across several subreddits. */
export type SweepResult = {
  items: SocialPostItem[];
  /** Subreddits whose fetch failed (rate limit, job timeout, network, …). */
  failed: string[];
  /** True when at least one failure was a 429. */
  rateLimited: boolean;
  /** How many subreddits were attempted. */
  attempted: number;
};

/** True when an error means "Mindcase told us to slow down". */
export function isRateLimit(err: unknown): boolean {
  return err instanceof MindcaseRateLimitError || (err instanceof Error && err.name === "MindcaseRateLimitError");
}

/**
 * A sweep is usable when at least one subreddit answered. When EVERY attempt
 * failed there is no data to assemble — throw so the service layer serves stale
 * cache or labeled demo data instead of an empty "live" response.
 */
function assertUsable(sweep: SweepResult): void {
  if (sweep.items.length > 0) return;
  if (sweep.failed.length === 0 || sweep.failed.length < sweep.attempted) return;
  if (sweep.rateLimited) throw new MindcaseRateLimitError("/agents/reddit/posts/run");
  throw new Error(`Mindcase: all ${sweep.attempted} subreddit fetch(es) failed.`);
}

/** Warning for a response built from a partially successful sweep. */
function partialWarning(sweep: SweepResult): string | undefined {
  if (sweep.failed.length === 0) return undefined;
  const reason = sweep.rateLimited ? " (Mindcase rate limit)" : "";
  return (
    `Partial data: ${sweep.failed.length} of ${sweep.attempted} subreddits ` +
    `unavailable${reason}.`
  );
}

/**
 * Exponential backoff for retry `attempt` (0-based): 2s, 4s, 8s, … capped, plus
 * up to 25% jitter so subreddits that failed together do not retry together.
 */
function backoffMs(attempt: number): number {
  return backoffDelayMs(attempt, { baseMs: BACKOFF_BASE_MS, maxMs: MAX_BACKOFF_MS });
}

/** An HTTP answer whose retry decision has already been made. */
class MindcaseHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MindcaseHttpError";
  }
}

/**
 * The validation complaint in a 422 body, scrubbed of anything credential-like
 * (and of our own key, should the upstream echo it), capped at 300 characters.
 * Null when the body is unreadable. Exported for tests.
 */
export async function validationDetail(
  res: { text(): Promise<string> },
  apiKey: string | undefined,
): Promise<string | null> {
  let raw: string;
  try {
    raw = await res.text();
  } catch {
    return null;
  }
  let body: unknown = raw;
  try {
    body = JSON.parse(raw);
  } catch {
    /* plain-text body */
  }
  const message = extractValidationMessage(body);
  if (!message) return null;
  let scrubbed = sanitizeText(message.replace(/\s+/g, " ").trim());
  if (apiKey) scrubbed = scrubbed.split(apiKey).join("***");
  return scrubbed.slice(0, 300) || null;
}

/**
 * How long to wait after a 429. Prefers the `Retry-After` header — seconds or
 * an HTTP-date — and falls back to exponential backoff. Always clamped so a
 * hostile/odd header can't park a worker for minutes.
 */
function retryAfterMs(header: string | null, attempt: number): number {
  if (header) {
    const seconds = Number(header.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_BACKOFF_MS, seconds * 1000);
    }
    const date = Date.parse(header);
    if (!Number.isNaN(date)) {
      return Math.min(MAX_BACKOFF_MS, Math.max(0, date - Date.now()));
    }
  }
  return backoffMs(attempt);
}

/** Replace job ids in a path so logs never carry per-request identifiers. */
function redactPath(path: string): string {
  return path.replace(/\/jobs\/[^/]+\//, "/jobs/.../");
}

/** Pull an array of records out of the various shapes Mindcase may return. */
function extractRecords(payload: MindcaseRecord | undefined): MindcaseRecord[] {
  if (!payload) return [];
  const candidates = [payload.data, payload.results, payload.items, payload.posts];
  for (const c of candidates) {
    if (Array.isArray(c)) return c as MindcaseRecord[];
  }
  if (Array.isArray(payload)) return payload as unknown as MindcaseRecord[];
  return [];
}

/** Strip anything secret-looking before logging an error. */
function sanitizeErr(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/Bearer\s+[A-Za-z0-9_\-.]+/g, "Bearer ***");
}

export const mindcaseSocialDataProvider = new MindcaseSocialDataProvider();
