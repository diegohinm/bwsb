import { communitySnapshotKey, resolveEffectiveRedditCommunities } from "../config/redditCommunities.js";
import type { SocialComments, SocialPosts } from "@prisma/client";

import { prisma } from "../lib/prisma.js";
import { num } from "../lib/numeric.js";
import {
  loadTickerCatalog,
  saveCommentTickers,
  savePostTickers,
} from "./tickerAssociations.repository.js";
import { extractFromParts } from "../services/extraction/tickerExtraction.service.js";
import {
  recordTickerActivity,
  type ActivityEntry,
} from "../services/social/tickerActivity.service.js";
import { increment } from "../lib/metrics.js";
import {
  classifyPostCategory,
  classifyThreadType,
} from "../services/social/dailyDiscussion.service.js";
import type {
  SocialContentType,
  SocialDataProviderName,
  SocialPostItem,
  SocialSentiment,
  SocialStance,
  SubredditPulseMetric,
  PulseTimeframe,
} from "../services/social/socialData.types.js";
import { REDACTION_MARKER } from "../services/social/redditContentDeletion.service.js";

/**
 * Social snapshot storage — the handoff between the ingestion worker and the API.
 *
 *   WORKER writes: saveSocialItems, savePulseSnapshot, saveTrendingTickers
 *   API reads:     readSocialItems, readLatestPulseMeta, readLatestTrendingTickers
 *
 * Posts and comments are stored in two tables (as specified) but both normalize
 * back into the same `SocialPostItem` the rest of the app already speaks, so the
 * existing aggregator and response assemblers work unchanged on DB-backed data.
 *
 * Author identities are never stored raw — only the anonymized `authorHash` the
 * provider layer produces.
 */

const COMMENT_TYPE: SocialContentType = "comment";

/** Fields shared by both tables, normalized identically. */
function baseItem(r: SocialPosts | SocialComments) {
  return {
    id: r.externalId,
    provider: (r.provider ?? "mock") as SocialDataProviderName,
    source: r.source ?? r.provider ?? "mock",
    subreddit: r.subreddit ?? "",
    ...(r.body ? { text: r.body } : {}),
    ...(r.url ? { url: r.url } : {}),
    ...(r.authorHash ? { authorHash: r.authorHash } : {}),
    ...(r.score !== null ? { score: r.score } : {}),
    createdAt: (r.postedAt ?? new Date()).toISOString(),
    tickers: r.tickers ?? [],
    sentiment: (r.sentiment ?? "neutral") as SocialSentiment,
    stance: (r.stance ?? "neutral") as SocialStance,
    confidence: num(r.confidence) ?? 0.5,
  };
}

function postToItem(r: SocialPosts): SocialPostItem {
  return {
    ...baseItem(r),
    type: (r.type ?? "post") as SocialContentType,
    ...(r.title ? { title: r.title } : {}),
    ...(r.commentCount !== null ? { numComments: r.commentCount } : {}),
    isScreenshot: r.isScreenshot,
  };
}

/** social_comments has no type/title/comment_count/is_screenshot column. */
function commentToItem(r: SocialComments): SocialPostItem {
  return {
    ...baseItem(r),
    type: COMMENT_TYPE,
    isScreenshot: false,
  };
}

// ── Worker writes ────────────────────────────────────────────────────────────

/**
 * Upsert normalized items, routing comments to `social_comments` and everything
 * else to `social_posts`. Keyed by the provider's own id, so re-ingesting the
 * same window refreshes rows instead of duplicating them.
 *
 * Items are written one at a time and NOT wrapped in a transaction: a single
 * malformed item must not discard a whole ingestion run.
 */
/**
 * The same Reddit item can arrive from two providers under two external ids
 * (a metered hash vs the bare Reddit id). The canonical-id unique indexes
 * (migration 20261230120000) refuse the second copy with P2002; that is a
 * duplicate to skip, not a reason to fail the whole page and its checkpoint.
 */
async function skipOnUniqueConflict<T>(write: () => Promise<T>): Promise<T | null> {
  try {
    return await write();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "P2002") {
      increment("reddit_duplicate_canonical_skipped_total");
      return null;
    }
    throw err;
  }
}

async function redactedExternalIds(items: SocialPostItem[]): Promise<Set<string>> {
  const commentIds = items.filter((i) => i.type === COMMENT_TYPE).map((i) => i.id);
  const postIds = items.filter((i) => i.type !== COMMENT_TYPE).map((i) => i.id);
  const [c, p] = await Promise.all([
    commentIds.length > 0
      ? prisma.socialComments.findMany({ where: { externalId: { in: commentIds }, body: REDACTION_MARKER }, select: { externalId: true } })
      : Promise.resolve([]),
    postIds.length > 0
      ? prisma.socialPosts.findMany({ where: { externalId: { in: postIds }, body: REDACTION_MARKER, title: null }, select: { externalId: true } })
      : Promise.resolve([]),
  ]);
  return new Set([...c, ...p].map((r) => r.externalId));
}

export async function saveSocialItems(
  items: SocialPostItem[],
): Promise<{ posts: number; comments: number }> {
  let posts = 0;
  let comments = 0;
  const pending: PendingAssociation[] = [];

  // TOMBSTONES STAY TOMBSTONES. A row redacted to the deletion marker
  // (services/social/redditContentDeletion.service.ts) is skipped entirely: the
  // update branch never restores its text, and it must not re-derive tickers or
  // sentiment from a provider copy that still holds the removed content either.
  const redacted = await redactedExternalIds(items);

  for (const it of items) {
    if (redacted.has(it.id)) continue;
    if (it.type === COMMENT_TYPE) {
      const row = await skipOnUniqueConflict(() => prisma.socialComments.upsert({
        where: { externalId: it.id },
        create: {
          externalId: it.id,
          provider: it.provider,
          source: it.source,
          subreddit: it.subreddit,
          // Known when the comment came from a thread-scoped job. Null only
          // when the source could not attribute it — never overwritten with
          // null on update, so an attribution learned later is not lost.
          postExternalId: it.postExternalId ?? null,
          // NULL for a top-level comment by design — see the column comment.
          parentCommentId: it.parentCommentId ?? null,
          body: it.text ?? null,
          url: it.url ?? null,
          authorHash: it.authorHash ?? null,
          score: it.score ?? null,
          tickers: it.tickers,
          sentiment: it.sentiment,
          stance: it.stance,
          confidence: it.confidence,
          flairText: it.flair ?? null,
          redditId: it.redditId ?? null,
          postedAt: it.createdAt,
        },
        // Only the volatile fields are refreshed — the identity and body of an
        // already-ingested comment stay as first captured.
        update: {
          score: it.score ?? null,
          tickers: it.tickers,
          sentiment: it.sentiment,
          stance: it.stance,
          confidence: it.confidence,
          // Refreshed on every pass: a permalink or flair that was missing when
          // the row was first seen must be filled in once the source supplies it.
          url: it.url ?? undefined,
          flairText: it.flair ?? undefined,
          redditId: it.redditId ?? undefined,
          postExternalId: it.postExternalId ?? undefined,
          // `undefined` skips the field, so a parent learned later is filled in
          // while a top-level comment is never overwritten back to null.
          parentCommentId: it.parentCommentId ?? undefined,
          fetchedAt: new Date(),
        },
      }));
      if (!row) continue;
      pending.push({ kind: "comment", rowId: row.id, item: it });
      comments += 1;
    } else {
      const row = await skipOnUniqueConflict(() => prisma.socialPosts.upsert({
        where: { externalId: it.id },
        create: {
          externalId: it.id,
          provider: it.provider,
          source: it.source,
          subreddit: it.subreddit,
          type: it.type,
          title: it.title ?? null,
          body: it.text ?? null,
          url: it.url ?? null,
          authorHash: it.authorHash ?? null,
          score: it.score ?? null,
          commentCount: it.numComments ?? null,
          tickers: it.tickers,
          sentiment: it.sentiment,
          stance: it.stance,
          confidence: it.confidence,
          isScreenshot: it.isScreenshot,
          // Classified HERE, once, so the read path is an indexed filter
          // rather than a title match it cannot index.
          postCategory: classifyPostCategory(it.title, it.subreddit, it.flair),
          // WHICH megathread, decided once here. Null for ordinary posts.
          discussionThreadType: classifyThreadType(it.title, it.subreddit, it.flair),
          flairText: it.flair ?? null,
          redditId: it.redditId ?? null,
          postedAt: it.createdAt,
        },
        update: {
          score: it.score ?? null,
          commentCount: it.numComments ?? null,
          // Re-evaluated on update too: a post edited into (or out of) the
          // daily format must not keep a stale category forever.
          postCategory: classifyPostCategory(it.title, it.subreddit, it.flair),
          discussionThreadType: classifyThreadType(it.title, it.subreddit, it.flair),
          url: it.url ?? undefined,
          flairText: it.flair ?? undefined,
          redditId: it.redditId ?? undefined,
          tickers: it.tickers,
          sentiment: it.sentiment,
          stance: it.stance,
          confidence: it.confidence,
          isScreenshot: it.isScreenshot,
          fetchedAt: new Date(),
        },
      }));
      if (!row) continue;
      pending.push({ kind: "post", rowId: row.id, item: it });
      posts += 1;
    }
  }

  await attachTickers(pending);

  increment("reddit_items_processed", posts + comments);
  return { posts, comments };
}

type PendingAssociation = {
  kind: "post" | "comment";
  rowId: string;
  item: SocialPostItem;
};

/**
 * Extract and persist ticker associations for freshly stored content.
 *
 * RUNS AFTER PERSISTENCE, AND CANNOT UNDO IT. The content rows are already
 * committed by the time this is called, and every failure path below is
 * swallowed and logged. A catalog read that times out, or one item whose text
 * trips the extractor, must never cost us the Reddit post itself — the
 * association can be recovered later by `social:backfill-tickers`, the post
 * cannot be recovered at all once the provider window has moved on.
 */
async function attachTickers(pending: PendingAssociation[]): Promise<void> {
  if (pending.length === 0) return;

  let catalog;
  try {
    // Once per batch, not once per item.
    catalog = await loadTickerCatalog();
  } catch (err) {
    console.error("[social] ticker catalog unavailable, skipping extraction:", err);
    return;
  }

  const activity: ActivityEntry[] = [];

  for (const entry of pending) {
    try {
      const matches = extractFromParts(catalog, entry.item.title, entry.item.text);
      const saved =
        entry.kind === "post"
          ? await savePostTickers(entry.rowId, matches)
          : await saveCommentTickers(entry.rowId, matches);

      // The bucket is about WHEN IT WAS SAID. Using the ingestion time would
      // pile a backfill of last week onto this afternoon and invent a surge —
      // so an item whose timestamp is unusable is left out of the aggregation
      // entirely rather than filed under "now".
      const occurredAt = new Date(entry.item.createdAt);
      if (Number.isNaN(occurredAt.getTime())) continue;

      // ONLY the first-time associations. A re-ingested post arrives here on
      // every poll; counting its mentions again each time would make the
      // ranking a measure of how often the worker ran.
      for (const ticker of saved.newSymbols) {
        activity.push({
          ticker,
          subreddit: entry.item.subreddit ?? null,
          sourceType: entry.kind === "post" ? "POST" : "COMMENT",
          stance: entry.item.stance ?? null,
          authorHash: entry.item.authorHash ?? null,
          occurredAt,
        });
      }
    } catch (err) {
      console.error(`[social] ticker extraction failed for ${entry.item.id}:`, err);
    }
  }

  // Aggregation is an optimization of a query, not a record of anything. It is
  // written last, in one batch, and its failure is logged and dropped: the
  // association rows it summarizes are already committed, so `npm run
  // backfill:reddit` can rebuild any bucket this loses. Letting it throw would
  // trade a recoverable counter for an unrecoverable Reddit item.
  if (activity.length > 0) {
    try {
      await recordTickerActivity(activity);
    } catch (err) {
      console.error("[social] ticker activity aggregation failed (content is saved):", err);
    }
  }
}

export interface PulseSnapshotInput {
  timeframe: PulseTimeframe;
  provider: string;
  source: string;
  isMock: boolean;
  warning: string | null;
  subreddits: SubredditPulseMetric[];
}

/** Append one pulse snapshot (one row per subreddit, shared snapshot_at). */
export async function savePulseSnapshot(
  input: PulseSnapshotInput,
  snapshotAt: string,
): Promise<number> {
  if (input.subreddits.length === 0) return 0;

  const created = await prisma.subredditPulseSnapshots.createMany({
    data: input.subreddits.map((s) => ({
      timeframe: input.timeframe,
      subreddit: s.subreddit,
      activityScore: s.activityScore,
      mentions: s.mentions,
      changePct: s.changePct,
      mood: s.mood,
      topTickers: s.topTickers,
      sentiment: s.sentiment,
      stance: s.stance,
      provider: input.provider,
      source: input.source,
      isMock: input.isMock,
      warning: input.warning,
      snapshotAt,
    })),
  });
  return created.count;
}

export interface TrendingTickerInput {
  timeframe: PulseTimeframe;
  symbol: string;
  mentionCount: number;
  sentiment: SocialSentiment;
  stance: SocialStance;
  price: number | null;
  changePct: number | null;
  providerSocial: string;
  providerMarket: string;
  isMock: boolean;
}

/** Append one trending-ticker snapshot (what the moving strip reads). */
export async function saveTrendingTickers(
  rows: TrendingTickerInput[],
  snapshotAt: string,
): Promise<number> {
  if (rows.length === 0) return 0;

  const created = await prisma.trendingTickerSnapshots.createMany({
    data: rows.map((r) => ({
      timeframe: communitySnapshotKey(r.timeframe),
      symbol: r.symbol.toUpperCase(),
      mentionCount: r.mentionCount,
      sentiment: r.sentiment,
      stance: r.stance,
      price: r.price,
      changePct: r.changePct,
      providerSocial: r.providerSocial,
      providerMarket: r.providerMarket,
      isMock: r.isMock,
      snapshotAt,
    })),
  });
  return created.count;
}

// ── API reads ────────────────────────────────────────────────────────────────

/**
 * Normalized items (posts + comments) inside a time window, newest first.
 * `ticker` restricts to items mentioning that symbol — `hasSome` compiles to the
 * array-overlap operator, which is what the GIN index on `tickers` serves.
 *
 * `subreddits` restricts to a set of communities. The narrowing happens in SQL
 * (`subreddit IN (…)`), NOT after the fact in JS — a filtered Pulse request must
 * not pay to read rows it will discard, and must not have its `limit` consumed
 * by rows from unselected communities.
 */
export async function readSocialItems(params: {
  sinceIso: string;
  limit?: number;
  ticker?: string;
  subreddit?: string;
  subreddits?: readonly string[];
}): Promise<SocialPostItem[]> {
  const limit = Math.min(2_000, params.limit ?? 1_000);

  // The same filter runs against both tables; each contributes up to `limit`
  // rows, matching the previous two-query behaviour.
  const where = {
    postedAt: { gte: new Date(params.sinceIso) },
    ...(params.ticker ? { tickers: { hasSome: [params.ticker.toUpperCase()] } } : {}),
    subreddit: {
      in: resolveEffectiveRedditCommunities(params.subreddits ?? (params.subreddit ? [params.subreddit] : undefined)),
    },
  };

  const [posts, comments] = await Promise.all([
    prisma.socialPosts.findMany({
      where,
      orderBy: { postedAt: "desc" },
      take: limit,
    }),
    prisma.socialComments.findMany({
      where,
      orderBy: { postedAt: "desc" },
      take: limit,
    }),
  ]);

  return [...posts.map(postToItem), ...comments.map(commentToItem)];
}

export interface PulseSnapshotMeta {
  timeframe: PulseTimeframe;
  provider: string;
  source: string;
  isMock: boolean;
  warning: string | null;
  snapshotAt: string;
}

/** Provenance of the newest stored pulse snapshot for a timeframe. */
export async function readLatestPulseMeta(
  timeframe: PulseTimeframe,
): Promise<PulseSnapshotMeta | null> {
  const r = await prisma.subredditPulseSnapshots.findFirst({
    where: {
      timeframe,
      subreddit: { in: resolveEffectiveRedditCommunities().flatMap((name) => [name, `r/${name}`]) },
    },
    orderBy: { snapshotAt: "desc" },
  });
  if (!r) return null;

  return {
    timeframe: r.timeframe as PulseTimeframe,
    provider: r.provider ?? "mock",
    source: r.source ?? r.provider ?? "mock",
    isMock: r.isMock,
    warning: r.warning,
    snapshotAt: r.snapshotAt.toISOString(),
  };
}

/**
 * One stored strip row, AS STORED. Unknown stays unknown: a NULL mention count
 * is not zero mentions, a NULL stance is not "neutral", and a NULL provider is
 * not a provider at all — the reader decides what to do with a row it cannot
 * vouch for, instead of this layer quietly filling in plausible values.
 */
export interface StoredTrendingTicker {
  symbol: string;
  mentionCount: number | null;
  stance: SocialStance | null;
  price: number | null;
  changePct: number | null;
  providerSocial: string | null;
  providerMarket: string | null;
  isMock: boolean;
  snapshotAt: string;
}

const STANCES: ReadonlySet<string> = new Set(["bullish", "bearish", "neutral"]);

/** The newest trending-ticker snapshot for a timeframe. */
export async function readLatestTrendingTickers(
  timeframe: PulseTimeframe,
  limit: number,
): Promise<StoredTrendingTicker[]> {
  // Newest snapshot_at first, then only that batch — rows from an earlier run
  // must never be blended into the current strip.
  const newest = await prisma.trendingTickerSnapshots.aggregate({
    where: { timeframe: communitySnapshotKey(timeframe) },
    _max: { snapshotAt: true },
  });
  if (!newest._max.snapshotAt) return [];

  // Ties on mention count break alphabetically — the same rule the Popular
  // Tickers directory uses (tickersRepository.listPopular) — so a ranked list
  // never reshuffles between two reads of the same batch.
  const rows = await prisma.trendingTickerSnapshots.findMany({
    where: { timeframe: communitySnapshotKey(timeframe), snapshotAt: newest._max.snapshotAt },
    orderBy: [{ mentionCount: { sort: "desc", nulls: "last" } }, { symbol: "asc" }],
    take: limit,
  });

  return rows.map((r) => ({
    symbol: r.symbol,
    mentionCount: r.mentionCount,
    stance: r.stance && STANCES.has(r.stance) ? (r.stance as SocialStance) : null,
    price: num(r.price),
    changePct: num(r.changePct),
    providerSocial: r.providerSocial,
    providerMarket: r.providerMarket,
    isMock: r.isMock,
    snapshotAt: r.snapshotAt.toISOString(),
  }));
}
