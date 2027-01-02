import { getRedditDataConfig } from "../../../config/redditDataConfig.js";
import { assertProviderCallsAllowed } from "../../../config/serviceRole.js";
import { requestJson } from "../../../providers/reddit/httpClient.js";
import { RedditProviderError } from "../../../providers/reddit/providerErrors.js";
import { assertCommunityIsActive } from "../redditRuntimeConfig.js";
import {
  asRecord,
  canonicalRedditId,
  commentRecord,
  contractUnverified,
  num,
  parseRecords,
  parseTimestamp,
  postRecord,
  str,
  walkDescending,
  type AdapterRequest,
  type AdapterResult,
  type DescPage,
  type ParsedRecord,
  type RedditSourceAdapter,
} from "./adapter.js";
import type { RedditSourceId } from "./catalog.js";
import { apiKeyFor, getRedditSourcesConfig } from "./sourceConfig.js";

/**
 * THE PAID LIVE ADAPTERS, built ONLY from the documented contracts recorded in
 * catalog.ts. Every endpoint, parameter and field below is quoted there with
 * its documentation URL; nothing is guessed. Where a doc only summarised a
 * field, the parser reads it defensively and the catalog marks the operation
 * `partial`.
 *
 * None of these runs unless the provider is enabled, has a key, paid providers
 * are switched on (REDDIT_PAID_PROVIDERS_ENABLED) and the shared monthly budget
 * accepts a reservation for the page about to be requested.
 */

/** Paid requests retry at most twice (the spec's limit), never more. */
function requestPolicy() {
  const config = getRedditDataConfig();
  return {
    timeoutMs: config.timeoutMs,
    maxRetries: Math.min(2, config.maxRetries),
    retryDelayMs: config.retryDelayMs,
  };
}

/**
 * Every paid adapter request starts here: refuse in an API-role process (the
 * same hard boundary Arctic Shift, Mindcase and Databento enforce), then
 * require the key. So no user request can reach these providers.
 */
function requireKey(id: RedditSourceId): string {
  assertProviderCallsAllowed(id);
  const key = apiKeyFor(id);
  if (!key) {
    throw new RedditProviderError(id, "not_configured", `${id}: no API key configured; no request sent`);
  }
  return key;
}

function baseUrl(id: RedditSourceId): string {
  return getRedditSourcesConfig().providers[id].baseUrl.replace(/\/+$/, "");
}

/** ISO 8601 with an offset and no milliseconds: `2026-12-29T12:00:00Z`. */
function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function threadUrl(community: string, threadId: string): string {
  return `https://www.reddit.com/r/${community}/comments/${threadId}/`;
}

/** A thread's comments are a tree, not a time-ordered listing: one bounded snapshot. */
async function walkThreadSnapshot(params: {
  provider: RedditSourceId;
  request: AdapterRequest;
  fetchPage: (cursor: string | null) => Promise<DescPage>;
}): Promise<AdapterResult> {
  const result = await walkDescending({
    provider: params.provider,
    // No lower bound: a tree page has no time order to stop on.
    window: { after: null, before: params.request.window.before },
    maxPages: params.request.maxPages,
    gate: params.request.gate,
    fetchPage: params.fetchPage,
  });
  const after = params.request.window.after?.getTime() ?? null;
  const items =
    after === null ? result.items : result.items.filter((i) => Date.parse(i.createdAt) > after);
  // A snapshot never proves the window complete.
  return { ...result, items, reachedWindowStart: false, stopReason: "thread snapshot (unordered)" };
}

// ─── FetchLayer ────────────────────────────────────────────────────────────
// https://fetchlayer.dev/documentation/reddit/openapi/community.json
//   POST /community-posts    {subreddit, sort:"new", pages, after, include, createdAfter}
//                            → {items[], nextCursor, pagesScraped, partial}
//   POST /community-comments {subreddit, pages, after} → {items[], nextCursor} (newest first)
// https://fetchlayer.dev/documentation/reddit/openapi/content.json
//   POST /post {url, sort, pages} → {comments[] (nested `children`), moreComments[]}
// Auth: Authorization: Bearer <key>. 1 credit per page of 25 (limit>25 just bills more pages);
// a 2xx empty page is billed too (verified live); failed requests are free; 402 = no credits.
// /community-comments ignores `before` and has no time filter: every call is the newest page.

/**
 * Credits one successful FetchLayer page cost. The docs say an empty result is
 * free, but live checks (2027-01-02) showed an empty /community-posts page
 * (createdAfter = now) billed 1 credit and reporting pagesScraped: 1. So the
 * provider's own pagesScraped figure is used whether or not rows came back, and
 * a 2xx page that does not report it (/post does not) counts as 1. Failed
 * requests never reach here: the walk settles or releases them in gate.fail.
 */
function fetchLayerUnits(body: Record<string, unknown>): number {
  const scraped = num(body, "pagesScraped");
  return scraped !== null && scraped >= 0 ? scraped : 1;
}

function fetchLayerPost(community: string, now: Date) {
  return (r: Record<string, unknown>): ParsedRecord | null => {
    const id = canonicalRedditId(str(r, "id") ?? str(r, "fullname"));
    const createdAt = parseTimestamp(r.createdAt);
    if (!id || !createdAt) return null;
    return postRecord("fetchlayer", community, {
      id,
      createdAt,
      title: str(r, "title"),
      body: str(r, "bodyText"),
      author: str(r, "author"),
      permalink: str(r, "permalink"),
      url: str(r, "url"),
      score: num(r, "score") ?? 0,
      commentCount: num(r, "commentCount") ?? 0,
      removed: r.removed === true,
    }, now);
  };
}

function fetchLayerComment(community: string, now: Date, threadId?: string) {
  return (r: Record<string, unknown>): ParsedRecord | null => {
    const id = canonicalRedditId(str(r, "id") ?? str(r, "fullname"));
    const createdAt = parseTimestamp(r.createdAt);
    if (!id || !createdAt) return null;
    return commentRecord("fetchlayer", community, {
      id,
      createdAt,
      body: str(r, "bodyText"),
      author: str(r, "author"),
      permalink: str(r, "permalink"),
      postId: canonicalRedditId(str(r, "postFullname")) ?? threadId ?? null,
      parentFullname: str(r, "parentFullname") ?? str(r, "parentId"),
      score: num(r, "score") ?? 0,
      removed: r.removed === true || str(r, "removedBy") !== null,
    }, now, threadId);
  };
}

/** Flatten FetchLayer's nested `comments[].children[]` tree. */
export function flattenCommentTree(nodes: unknown, out: Record<string, unknown>[] = [], depth = 0): Record<string, unknown>[] {
  if (!Array.isArray(nodes) || depth > 50) return out;
  for (const node of nodes) {
    const record = asRecord(node);
    if (!record) continue;
    out.push(record);
    flattenCommentTree(record.children, out, depth + 1);
  }
  return out;
}

export const fetchLayerAdapter: RedditSourceAdapter = {
  id: "fetchlayer",
  order: "desc",
  async fetch(request) {
    assertCommunityIsActive(request.community);
    const key = requireKey("fetchlayer");
    const base = baseUrl("fetchlayer");
    const policy = requestPolicy();
    const headers = { Authorization: `Bearer ${key}` };
    const now = new Date();
    const call = async (path: string, body: Record<string, unknown>, label: string) => {
      const response = await requestJson<unknown>({
        provider: "fetchlayer",
        url: `${base}${path}`,
        method: "POST",
        headers,
        body,
        ...policy,
        label,
        // A read, and failed requests are not billed: safe to retry.
        idempotent: true,
      });
      const envelope = asRecord(response);
      if (!envelope) throw new RedditProviderError("fetchlayer", "invalid_response", `${label}: body is not an object`);
      return envelope;
    };
    const page = (envelope: Record<string, unknown>, key: "items" | "comments", label: string) => {
      const raw = key === "comments" ? flattenCommentTree(envelope.comments) : envelope[key];
      if (!Array.isArray(raw)) {
        throw new RedditProviderError("fetchlayer", "invalid_response", `${label}: no "${key}" array in the response`);
      }
      return raw as unknown[];
    };

    if (request.stream === "POSTS") {
      return walkDescending({
        provider: "fetchlayer",
        window: request.window,
        maxPages: request.maxPages,
        gate: request.gate,
        // createdAfter is documented as "at or after" with sort=new: the server
        // itself stops at the window start, so a listing end IS the window start.
        serverBoundedAtAfter: request.window.after !== null,
        fetchPage: async (cursor) => {
          const envelope = await call(
            "/community-posts",
            {
              subreddit: request.community,
              sort: "new",
              pages: 1,
              include: ["body"],
              ...(request.window.after ? { createdAfter: isoSeconds(request.window.after) } : {}),
              ...(cursor ? { after: cursor } : {}),
            },
            "community-posts",
          );
          const raw = page(envelope, "items", "community-posts");
          const records = parseRecords("fetchlayer", raw, fetchLayerPost(request.community, now), "community-posts");
          const units = fetchLayerUnits(envelope);
          return {
            records,
            nextCursor: str(envelope, "nextCursor"),
            units,
            partial: envelope.partial === true,
          };
        },
      });
    }

    if (!request.threadId) {
      return walkDescending({
        provider: "fetchlayer",
        window: request.window,
        maxPages: request.maxPages,
        gate: request.gate,
        fetchPage: async (cursor) => {
          const envelope = await call(
            "/community-comments",
            { subreddit: request.community, pages: 1, ...(cursor ? { after: cursor } : {}) },
            "community-comments",
          );
          const raw = page(envelope, "items", "community-comments");
          const records = parseRecords("fetchlayer", raw, fetchLayerComment(request.community, now), "community-comments");
          const units = fetchLayerUnits(envelope);
          return { records, nextCursor: str(envelope, "nextCursor"), units };
        },
      });
    }

    return walkThreadSnapshot({
      provider: "fetchlayer",
      request: { ...request, maxPages: 1 },
      fetchPage: async () => {
        const envelope = await call(
          "/post",
          { url: threadUrl(request.community, request.threadId), sort: "new", pages: 1 },
          "post",
        );
        const raw = page(envelope, "comments", "post");
        const records = parseRecords("fetchlayer", raw, fetchLayerComment(request.community, now, request.threadId), "post");
        const units = fetchLayerUnits(envelope);
        return { records, nextCursor: null, units };
      },
    });
  },
};

// ─── SocialTap ─────────────────────────────────────────────────────────────
// https://socialtap.dev/apis/reddit/subreddit-posts/  GET /subreddit_posts?url=&sort=&cursor=
// https://socialtap.dev/apis/reddit/comments/         GET /comments?url=&sort=&cursor=
// Header x-api-key. Envelope {data[], page{has_more,next_cursor}, meta{credits_charged, credits_remaining}}.
// No subreddit-wide comment feed exists, so that operation is not implemented.

function socialTapScore(r: Record<string, unknown>): number {
  const platform = asRecord(asRecord(r.platform_specific)?.reddit);
  return (platform && num(platform, "score")) ?? num(asRecord(r.metrics) ?? {}, "like_count") ?? 0;
}

function socialTapAuthor(r: Record<string, unknown>): string | null {
  const author = asRecord(r.author);
  return author ? str(author, "username") : str(r, "author");
}

function socialTapDeleted(r: Record<string, unknown>): boolean {
  const platform = asRecord(asRecord(r.platform_specific)?.reddit);
  return r.is_deleted === true || platform?.is_deleted === true;
}

function socialTapPage(envelope: Record<string, unknown>, label: string) {
  const raw = envelope.data;
  if (!Array.isArray(raw)) {
    throw new RedditProviderError("socialtap", "invalid_response", `${label}: no "data" array in the response`);
  }
  const pageInfo = asRecord(envelope.page) ?? {};
  const meta = asRecord(envelope.meta) ?? {};
  const charged = num(meta, "credits_charged");
  const remaining = num(meta, "credits_remaining");
  return {
    raw: raw as unknown[],
    nextCursor: pageInfo.has_more === true ? str(pageInfo, "next_cursor") : null,
    units: charged ?? 1, // every page is billed, empty included
    ...(remaining !== null && remaining >= 0 ? { providerRemainingCredits: remaining } : {}),
  };
}

export const socialTapAdapter: RedditSourceAdapter = {
  id: "socialtap",
  order: "desc",
  async fetch(request) {
    assertCommunityIsActive(request.community);
    if (request.stream === "COMMENTS" && !request.threadId) {
      contractUnverified("socialtap", "subreddit-wide comments (no such endpoint)");
    }
    const key = requireKey("socialtap");
    const base = baseUrl("socialtap");
    const policy = requestPolicy();
    const now = new Date();
    const get = async (path: string, query: Record<string, string>, label: string) => {
      const url = new URL(`${base}${path}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const response = await requestJson<unknown>({
        provider: "socialtap",
        url: url.toString(),
        headers: { "x-api-key": key },
        ...policy,
        label,
      });
      const envelope = asRecord(response);
      if (!envelope) throw new RedditProviderError("socialtap", "invalid_response", `${label}: body is not an object`);
      return envelope;
    };

    if (request.stream === "POSTS") {
      return walkDescending({
        provider: "socialtap",
        window: request.window,
        maxPages: request.maxPages,
        gate: request.gate,
        fetchPage: async (cursor) => {
          const envelope = await get(
            "/subreddit_posts",
            { url: `https://www.reddit.com/r/${request.community}/`, sort: "new", ...(cursor ? { cursor } : {}) },
            "subreddit_posts",
          );
          const pageData = socialTapPage(envelope, "subreddit_posts");
          const records = parseRecords("socialtap", pageData.raw, (r) => {
            const id = canonicalRedditId(str(r, "id"));
            const createdAt = parseTimestamp(r.published_at);
            if (!id || !createdAt) return null;
            const platform = asRecord(asRecord(r.platform_specific)?.reddit) ?? {};
            return postRecord("socialtap", request.community, {
              id,
              createdAt,
              title: str(r, "title"),
              body: str(r, "text"),
              author: socialTapAuthor(r),
              permalink: str(r, "url"),
              url: null,
              score: socialTapScore(r),
              commentCount: num(asRecord(r.metrics) ?? {}, "comment_count") ?? 0,
              flair: str(platform, "flair"),
              removed: socialTapDeleted(r),
            }, now);
          }, "subreddit_posts");
          return {
            records,
            nextCursor: pageData.nextCursor,
            units: pageData.units,
            ...(pageData.providerRemainingCredits !== undefined ? { providerRemainingCredits: pageData.providerRemainingCredits } : {}),
          };
        },
      });
    }

    return walkThreadSnapshot({
      provider: "socialtap",
      request,
      fetchPage: async (cursor) => {
        const envelope = await get(
          "/comments",
          { url: threadUrl(request.community, request.threadId), sort: "new", ...(cursor ? { cursor } : {}) },
          "comments",
        );
        const pageData = socialTapPage(envelope, "comments");
        const records = parseRecords("socialtap", pageData.raw, (r) => {
          const id = canonicalRedditId(str(r, "id"));
          const createdAt = parseTimestamp(r.published_at);
          if (!id || !createdAt) return null;
          return commentRecord("socialtap", request.community, {
            id,
            createdAt,
            body: str(r, "text"),
            author: socialTapAuthor(r),
            permalink: str(r, "url"),
            postId: canonicalRedditId(str(r, "post_id")) ?? request.threadId,
            parentFullname: str(r, "parent_id"),
            score: socialTapScore(r),
            removed: socialTapDeleted(r),
          }, now, request.threadId);
        }, "comments");
        return {
          records,
          nextCursor: pageData.nextCursor,
          units: pageData.units,
          ...(pageData.providerRemainingCredits !== undefined ? { providerRemainingCredits: pageData.providerRemainingCredits } : {}),
        };
      },
    });
  },
};

// ─── ScrapeCreators ────────────────────────────────────────────────────────
// https://docs.scrapecreators.com/v1/reddit/subreddit
//   GET /v1/reddit/subreddit?subreddit=&sort=new&after=&trim=true → {posts[], after, credits_charged, credits_remaining}
// https://docs.scrapecreators.com/v1/reddit/post/comments
//   GET /v1/reddit/post/comments?url=&cursor=&trim=true → {comments[], more{has_more,cursor}}
// Header x-api-key. 1 credit per request, empty included; failed requests: not
// stated in the docs, so treated as billed (budget.ts settles them at the reservation).

export const scrapeCreatorsAdapter: RedditSourceAdapter = {
  id: "scrapecreators",
  order: "desc",
  async fetch(request) {
    assertCommunityIsActive(request.community);
    if (request.stream === "COMMENTS" && !request.threadId) {
      contractUnverified("scrapecreators", "subreddit-wide comments (no such endpoint)");
    }
    const key = requireKey("scrapecreators");
    const base = baseUrl("scrapecreators");
    const policy = requestPolicy();
    const now = new Date();
    const get = async (path: string, query: Record<string, string>, label: string) => {
      const url = new URL(`${base}${path}`);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      const response = await requestJson<unknown>({
        provider: "scrapecreators",
        url: url.toString(),
        headers: { "x-api-key": key },
        ...policy,
        label,
      });
      const envelope = asRecord(response);
      if (!envelope) throw new RedditProviderError("scrapecreators", "invalid_response", `${label}: body is not an object`);
      if (envelope.success === false) {
        throw new RedditProviderError("scrapecreators", "invalid_response", `${label}: success=false`);
      }
      return envelope;
    };
    const units = (envelope: Record<string, unknown>) => num(envelope, "credits_charged") ?? 1;
    const remaining = (envelope: Record<string, unknown>) => {
      const value = num(envelope, "credits_remaining");
      return value !== null && value >= 0 ? { providerRemainingCredits: value } : {};
    };

    if (request.stream === "POSTS") {
      return walkDescending({
        provider: "scrapecreators",
        window: request.window,
        maxPages: request.maxPages,
        gate: request.gate,
        fetchPage: async (cursor) => {
          const envelope = await get(
            "/v1/reddit/subreddit",
            { subreddit: request.community, sort: "new", trim: "true", ...(cursor ? { after: cursor } : {}) },
            "subreddit",
          );
          if (!Array.isArray(envelope.posts)) {
            throw new RedditProviderError("scrapecreators", "invalid_response", 'subreddit: no "posts" array in the response');
          }
          const records = parseRecords("scrapecreators", envelope.posts, (r) => {
            const id = canonicalRedditId(str(r, "id") ?? str(r, "name"));
            const createdAt = parseTimestamp(r.created_utc);
            if (!id || !createdAt) return null;
            return postRecord("scrapecreators", request.community, {
              id,
              createdAt,
              title: str(r, "title"),
              body: str(r, "selftext"),
              author: str(r, "author"),
              permalink: str(r, "permalink"),
              url: str(r, "url"),
              score: num(r, "score") ?? 0,
              commentCount: num(r, "num_comments") ?? 0,
              flair: str(r, "link_flair_text"),
              removed: false,
            }, now);
          }, "subreddit");
          const charged = units(envelope);
          return {
            records,
            nextCursor: str(envelope, "after"),
            units: charged,
            ...remaining(envelope),
          };
        },
      });
    }

    return walkThreadSnapshot({
      provider: "scrapecreators",
      request,
      fetchPage: async (cursor) => {
        const envelope = await get(
          "/v1/reddit/post/comments",
          { url: threadUrl(request.community, request.threadId), trim: "true", ...(cursor ? { cursor } : {}) },
          "post/comments",
        );
        if (!Array.isArray(envelope.comments)) {
          throw new RedditProviderError("scrapecreators", "invalid_response", 'post/comments: no "comments" array in the response');
        }
        const more = asRecord(envelope.more) ?? {};
        const records = parseRecords("scrapecreators", envelope.comments, (r) => {
          const id = canonicalRedditId(str(r, "id") ?? str(r, "name"));
          const createdAt = parseTimestamp(r.created_utc);
          if (!id || !createdAt) return null;
          return commentRecord("scrapecreators", request.community, {
            id,
            createdAt,
            body: str(r, "body"),
            author: str(r, "author"),
            permalink: str(r, "permalink"),
            postId: canonicalRedditId(str(r, "link_id")) ?? request.threadId,
            parentFullname: str(r, "parent_id"),
            score: num(r, "score") ?? 0,
            removed: false,
          }, now, request.threadId);
        }, "post/comments");
        const charged = units(envelope);
        return {
          records,
          nextCursor: more.has_more === true ? str(more, "cursor") : null,
          units: charged,
          ...remaining(envelope),
        };
      },
    });
  },
};

// ─── PullPush ──────────────────────────────────────────────────────────────
// Its documentation (https://pullpush.io/) could not be read on 2026-12-29, so
// no request is ever built for it. Selection never reaches this (every
// operation is `unverified` in the catalog); the stub exists so a
// misconfiguration fails loudly instead of inventing an endpoint.
export const pullPushAdapter: RedditSourceAdapter = {
  id: "pullpush",
  order: "asc",
  async fetch(request) {
    return contractUnverified("pullpush", request.stream === "POSTS" ? "posts" : "comments");
  },
};
