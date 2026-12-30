import { RedditProviderError } from "../../../providers/reddit/providerErrors.js";
import type { NormalizedRedditComment, NormalizedRedditPost } from "../../../providers/reddit/types.js";
import {
  commentToSocialItem,
  postToSocialItem,
} from "../../social/providers/arcticShiftSocialData.provider.js";
import type { SocialDataProviderName, SocialPostItem } from "../../social/socialData.types.js";
import { BudgetExceededError, type Reservation, type SpendGate } from "./budget.js";
import type { RedditSourceId } from "./catalog.js";

/**
 * THE COMMON PROVIDER CONTRACT.
 *
 * Every Reddit upstream — free archive or paid live scraper — is reduced to one
 * call: "give me what was published in this window, for this stream". What
 * comes back is the existing normalized `SocialPostItem`, so persistence,
 * ticker extraction, stance and dedup are shared and cannot drift per provider.
 *
 * TWO SHAPES OF WALK.
 *
 *   asc   (Arctic Shift) one page per call, oldest first from `after`. The
 *         caller pages forward with `newestSeenAt` (runSyncUntilCurrent).
 *   desc  (live listings) newest first; the adapter walks backwards inside ONE
 *         call until it crosses `after`, runs out of listing, or hits the page
 *         budget. Whatever it could not reach is reported, never invented: the
 *         sync records it as a coverage gap for historical recovery.
 *
 * Billing is not the adapter's decision: it is handed a SpendGate and reserves
 * one unit before every billable page. A reservation the ledger refuses ends
 * the walk; on the first page it is a failure (budget_exhausted).
 */

export type StreamKind = "POSTS" | "COMMENTS";

export type AdapterWindow = {
  /** Exclusive lower bound. Null only when the caller has no anchor at all. */
  after: Date | null;
  before: Date;
};

export type AdapterRequest = {
  community: string;
  stream: StreamKind;
  /** "" for the community-wide stream; a bare Reddit post id for one thread. */
  threadId: string;
  window: AdapterWindow;
  /** Page size hint (asc providers). */
  maxResults: number;
  /** Most billable pages this call may spend (desc providers). */
  maxPages: number;
  gate: SpendGate;
};

export type AdapterResult = {
  items: SocialPostItem[];
  /** Records the upstream returned (all pages), before window filtering. */
  receivedCount: number;
  order: "asc" | "desc";
  /** asc: the page was full. desc: always false (the walk is finished). */
  hasMore: boolean;
  /** desc: the walk reached `window.after` (or the server-side lower bound). */
  reachedWindowStart: boolean;
  newestSeenAt: Date | null;
  newestSeenId: string | null;
  oldestSeenAt: Date | null;
  /** Archive indexing lag (asc archives); null for live providers. */
  lagSeconds: number | null;
  pages: number;
  /** What this call cost, per the ledger (0 for free providers). */
  chargedUsd: number;
  /** Canonical (bare) ids the provider reports as deleted/removed. */
  removedRedditIds: string[];
  /** False when the provider's cursor repeated or moved backwards. */
  paginationValid: boolean;
  /** Why a desc walk stopped before the window start, when it did. */
  stopReason?: string;
};

export interface RedditSourceAdapter {
  readonly id: RedditSourceId;
  readonly order: "asc" | "desc";
  fetch(request: AdapterRequest): Promise<AdapterResult>;
}

/** One record as parsed from a provider page, before window filtering. */
export type ParsedRecord = {
  /** Bare Reddit id. */
  id: string;
  createdAt: Date;
  /** Null when the record is unusable as content (no body/title) or removed. */
  item: SocialPostItem | null;
  removed: boolean;
};

export type DescPage = {
  records: ParsedRecord[];
  nextCursor: string | null;
  /** Billable units this page actually cost (pages, credits, requests). */
  units: number;
  /** The provider's own statement of the charge in USD, when it makes one. */
  providerReportedUsd?: number;
  /** The provider's own remaining-credit balance after this page, when it reports one. */
  providerRemainingCredits?: number;
  /** The listing was truncated by the provider (e.g. FetchLayer partial=true). */
  partial?: boolean;
};

/** Strip any `t1_`/`t3_` prefix. The canonical cross-provider identity. */
export function canonicalRedditId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const bare = value.trim().replace(/^t\d_/, "");
  return /^[a-z0-9]+$/i.test(bare) ? bare.toLowerCase() : null;
}

export function toFullname(kind: StreamKind, id: string): string {
  return `${kind === "POSTS" ? "t3" : "t1"}_${id}`;
}

const REMOVED_BODIES = new Set(["[deleted]", "[removed]"]);

export function isRemovedText(value: string | null | undefined): boolean {
  return typeof value === "string" && REMOVED_BODIES.has(value.trim());
}

/** ISO 8601 or epoch seconds → Date; null when unparseable. */
export function parseTimestamp(value: unknown): Date | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const d = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && /^\d+(\.\d+)?$/.test(value.trim())) return parseTimestamp(numeric);
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function str(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function num(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Fields every adapter maps onto, before the shared converter runs. */
export type PostFields = {
  id: string;
  createdAt: Date;
  title: string | null;
  body: string | null;
  author: string | null;
  permalink: string | null;
  url: string | null;
  score: number;
  commentCount: number;
  flair?: string | null;
  removed: boolean;
};

export type CommentFields = {
  id: string;
  createdAt: Date;
  body: string | null;
  author: string | null;
  permalink: string | null;
  /** Bare id of the post the comment belongs to. */
  postId: string | null;
  /** Parent fullname (t1_/t3_) when the provider reports it. */
  parentFullname: string | null;
  score: number;
  removed: boolean;
};

/**
 * Normalize through the SAME converter the archive uses, so classification,
 * ticker extraction, permalink canonicalization and author hashing are
 * identical whichever provider fetched the row.
 */
export function postRecord(
  provider: SocialDataProviderName,
  community: string,
  fields: PostFields,
  fetchedAt: Date,
): ParsedRecord {
  const removed = fields.removed || isRemovedText(fields.body);
  const normalized: NormalizedRedditPost = {
    externalId: fields.id,
    fullname: toFullname("POSTS", fields.id),
    subreddit: community,
    author: fields.author,
    title: fields.title ?? "",
    body: removed ? null : fields.body,
    permalink: fields.permalink ?? `/r/${community}/comments/${fields.id}/`,
    url: fields.url,
    score: fields.score,
    upvoteRatio: null,
    commentCount: fields.commentCount,
    createdAt: fields.createdAt,
    fetchedAt,
    primarySource: provider as NormalizedRedditPost["primarySource"],
    sources: [provider as NormalizedRedditPost["primarySource"]],
    raw: fields.flair ? { link_flair_text: fields.flair } : {},
  };
  const item = removed ? null : postToSocialItem(normalized, community, provider);
  return { id: fields.id, createdAt: fields.createdAt, item, removed };
}

export function commentRecord(
  provider: SocialDataProviderName,
  community: string,
  fields: CommentFields,
  fetchedAt: Date,
  threadId?: string,
): ParsedRecord {
  const removed = fields.removed || isRemovedText(fields.body);
  const normalized: NormalizedRedditComment = {
    externalId: fields.id,
    fullname: toFullname("COMMENTS", fields.id),
    postId: fields.postId ?? "",
    parentId: fields.parentFullname,
    subreddit: community,
    author: fields.author,
    body: removed ? null : fields.body,
    permalink: fields.permalink,
    score: fields.score,
    createdAt: fields.createdAt,
    fetchedAt,
    primarySource: provider as NormalizedRedditComment["primarySource"],
    sources: [provider as NormalizedRedditComment["primarySource"]],
  };
  const item = removed ? null : commentToSocialItem(normalized, threadId || undefined, community, provider);
  return { id: fields.id, createdAt: fields.createdAt, item, removed };
}

/**
 * Parse a page's records, failing SAFE: one malformed record is skipped, but a
 * non-empty page on which nothing parses is a contract break, not "no data".
 */
export function parseRecords<T>(
  provider: RedditSourceId,
  raw: unknown[],
  parse: (record: Record<string, unknown>) => T | null,
  label: string,
): T[] {
  const out: T[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (!record) continue;
    const parsed = parse(record);
    if (parsed) out.push(parsed);
  }
  if (raw.length > 0 && out.length === 0) {
    throw new RedditProviderError(
      provider,
      "invalid_response",
      `${label}: ${raw.length} record(s) returned, none had a usable id and publication time`,
    );
  }
  return out;
}

/**
 * Walk a newest-first listing backwards until the window start.
 *
 * Billing happens here, one reservation per page, BEFORE the request. The walk
 * stops at the first of: a record at or before `after` (window reached), no
 * next cursor (listing exhausted), the page budget, a refused reservation, a
 * repeated cursor (invalid pagination), or a later page failing (earlier pages
 * are kept and the unreached range is reported).
 */
export async function walkDescending(params: {
  provider: RedditSourceId;
  window: AdapterWindow;
  maxPages: number;
  gate: SpendGate;
  /** True when the server itself bounds the listing at `after` (createdAfter). */
  serverBoundedAtAfter?: boolean;
  fetchPage: (cursor: string | null, pageIndex: number) => Promise<DescPage>;
}): Promise<AdapterResult> {
  const after = params.window.after?.getTime() ?? null;
  const before = params.window.before.getTime();
  const seenCursors = new Set<string>();
  const byId = new Map<string, ParsedRecord>();
  const removed = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  let received = 0;
  let charged = 0;
  let reached = false;
  let paginationValid = true;
  let stopReason: string | undefined;
  let newest: { at: Date; id: string } | null = null;
  let oldest: Date | null = null;

  for (let pageIndex = 0; pageIndex < Math.max(1, params.maxPages); pageIndex += 1) {
    let reservation: Reservation | null;
    try {
      reservation = await params.gate.reserve(1);
    } catch (err) {
      if (pageIndex === 0) throw err;
      stopReason = err instanceof BudgetExceededError ? `budget: ${err.message}` : "reservation refused";
      break;
    }

    let page: DescPage;
    try {
      page = await params.fetchPage(cursor, pageIndex);
    } catch (err) {
      // Released when the failure is provably unbilled; otherwise settled at the
      // reserved maximum (an unknown outcome is assumed billed).
      charged += await params.gate.fail(reservation, err);
      if (pageIndex === 0) throw err;
      stopReason = `page ${pageIndex + 1} failed: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`;
      break;
    }
    pages += 1;
    charged += await params.gate.settle(reservation, {
      units: page.units,
      ...(page.providerReportedUsd !== undefined ? { providerReportedUsd: page.providerReportedUsd } : {}),
      ...(page.providerRemainingCredits !== undefined ? { providerRemainingCredits: page.providerRemainingCredits } : {}),
    });

    received += page.records.length;
    for (const record of page.records) {
      const t = record.createdAt.getTime();
      if (!newest || t > newest.at.getTime()) newest = { at: record.createdAt, id: record.id };
      if (!oldest || t < oldest.getTime()) oldest = record.createdAt;
      if (record.removed) removed.add(record.id);
      if (t > before) continue; // published after the window (clock skew) — next tick
      if (after !== null && t <= after) continue;
      if (!byId.has(record.id)) byId.set(record.id, record);
    }

    if (after !== null && oldest && oldest.getTime() <= after) {
      reached = true;
      break;
    }
    if (page.records.length === 0) {
      // An empty page proves nothing unless the server bounded the query.
      reached = params.serverBoundedAtAfter === true;
      if (!reached) stopReason = "empty page";
      break;
    }
    if (!page.nextCursor) {
      // End of the listing. With a server-side lower bound that IS the window
      // start; without one it is the listing's depth limit — a real gap.
      reached = params.serverBoundedAtAfter === true;
      if (!reached) stopReason = "listing exhausted before the window start";
      break;
    }
    if (seenCursors.has(page.nextCursor)) {
      paginationValid = false;
      stopReason = "provider cursor repeated";
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
    if (pageIndex + 1 >= Math.max(1, params.maxPages)) stopReason = `page budget (${params.maxPages}) spent`;
  }

  const items: SocialPostItem[] = [];
  for (const record of byId.values()) if (record.item) items.push(record.item);

  return {
    items,
    receivedCount: received,
    order: "desc",
    hasMore: false,
    reachedWindowStart: reached,
    newestSeenAt: newest?.at ?? null,
    newestSeenId: newest?.id ?? null,
    oldestSeenAt: oldest,
    lagSeconds: null,
    pages,
    chargedUsd: charged,
    removedRedditIds: [...removed],
    paginationValid,
    ...(stopReason && !reached ? { stopReason } : {}),
  };
}

/** Thrown by an adapter whose provider contract has not been verified. */
export function contractUnverified(provider: RedditSourceId, operation: string): never {
  throw new RedditProviderError(
    provider,
    "not_configured",
    `${provider} ${operation}: provider contract unverified — no request sent`,
  );
}
