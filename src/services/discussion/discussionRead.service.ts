import type { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { increment } from "../../lib/metrics.js";
import { canonicalCommentUrl } from "../social/redditPermalink.js";
import {
  badgesForComments,
  badgesForPosts,
  type TickerBadge,
} from "../../repositories/tickerAssociations.repository.js";
import { DISPLAY_THRESHOLD } from "../extraction/tickerExtraction.service.js";
import { normalizeSearchQuery, searchTerms, type NormalizedSearch } from "./searchQuery.js";
import { loadTickerCatalog } from "../../repositories/tickerAssociations.repository.js";
import {
  DAILY_DISCUSSION_SUBREDDIT,
  DAILY_DISCUSSION_WINDOW_HOURS,
  type DiscussionThreadType,
} from "../social/dailyDiscussion.service.js";
import {
  toAuthorHandle,
  toSentiment,
  type DiscussionComment,
  type DiscussionCommentContext,
  type DiscussionPost,
} from "../../realtime/discussionEvents.js";
import {
  analyticsAllowedFor,
  presentContent,
  provenancesPermitting,
  provenancesWithAnalytics,
  safeRedditLink,
  type PresentedContent,
} from "../social/redditContentPresentation.service.js";

/**
 * The Discussion feed's READ path — the initial snapshot a client loads before
 * the stream starts delivering deltas.
 *
 * It reads `social_posts` / `social_comments`, the same worker-written store
 * every other ticker-social surface uses, so opening the tab costs no upstream
 * request no matter how many people have it open.
 *
 * It is a FEED, not an analysis: rows are normalized, filtered and ordered, and
 * nothing here summarizes, scores or reinterprets what was said.
 */

export const DISCUSSION_SORTS = ["newest", "upvotes", "comments"] as const;
export type DiscussionSort = (typeof DISCUSSION_SORTS)[number];

export function isDiscussionSort(value: unknown): value is DiscussionSort {
  return typeof value === "string" && (DISCUSSION_SORTS as readonly string[]).includes(value);
}

/**
 * The sortable columns, as the table names them.
 *
 * A WHITELIST, not a passthrough: the value arrives from a query string and
 * ends up naming a column, so anything outside this list is refused rather than
 * interpolated.
 */
export const SORT_FIELDS = ["votes", "comments", "publishedAt"] as const;
export type SortField = (typeof SORT_FIELDS)[number];

export const SORT_DIRECTIONS = ["asc", "desc"] as const;
export type SortDirection = (typeof SORT_DIRECTIONS)[number];

export function isSortField(v: unknown): v is SortField {
  return typeof v === "string" && (SORT_FIELDS as readonly string[]).includes(v);
}
export function isSortDirection(v: unknown): v is SortDirection {
  return typeof v === "string" && (SORT_DIRECTIONS as readonly string[]).includes(v);
}

export const MAX_FEED_LIMIT = 200;
export const DEFAULT_FEED_LIMIT = 60;

export const CONTENT_TYPES = ["all", "post", "comment", "daily_discussion"] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export const SENTIMENTS = ["all", "bullish", "neutral", "bearish"] as const;
export type SentimentFilter = (typeof SENTIMENTS)[number];

export function isContentType(v: unknown): v is ContentType {
  return typeof v === "string" && (CONTENT_TYPES as readonly string[]).includes(v);
}
export function isSentimentFilter(v: unknown): v is SentimentFilter {
  return typeof v === "string" && (SENTIMENTS as readonly string[]).includes(v);
}

export type DiscussionQuery = {
  symbol: string;
  subreddits?: string[];
  /** Only content posted at or after this instant. */
  since?: Date;
  search?: string;
  sort?: DiscussionSort;
  limit?: number;
};

export type DiscussionSnapshot = {
  posts: DiscussionPost[];
  comments: DiscussionComment[];
  meta: {
    ticker: string;
    sort: DiscussionSort;
    subreddits: string[] | null;
    since: string | null;
    search: string | null;
    postCount: number;
    commentCount: number;
    /** Providers that contributed rows — reported, never assumed. */
    providers: string[];
    isMock: boolean;
    /** Newest content instant in the snapshot, the stream's starting cursor. */
    latestAt: string | null;
  };
};

/**
 * `tickers` is a text[]; `has` compiles to the GIN-indexed `@>` operator.
 *
 * The ticker association is DERIVED from the text, so a ticker-scoped feed only
 * selects rows whose provenance is permitted analytics — the selection itself
 * would otherwise publish the association.
 */
function tickerWhere(symbol: string, subreddits?: string[], since?: Date) {
  return {
    tickers: { has: symbol.toUpperCase() },
    provider: { in: provenancesWithAnalytics() },
    ...(subreddits && subreddits.length > 0 ? { subreddit: { in: subreddits } } : {}),
    ...(since ? { postedAt: { gte: since } } : {}),
  };
}

/**
 * Text clauses limited to the providers whose items SHOW that text.
 *
 * Searching hidden text and returning only the preview would still answer
 * "does the part you cannot see contain X?" — repeated, that reconstructs the
 * hidden part. So a title matches only where titles are displayed (PREVIEW and
 * above) and a body only under FULL; tickers, subreddit and the pseudonymous
 * handle stay searchable everywhere an item is shown.
 */
function visibleTitle(contains: Prisma.StringFilter<"SocialPosts">): Prisma.SocialPostsWhereInput {
  return { title: contains, provider: { in: provenancesPermitting("preview") } };
}
function visiblePostBody(contains: Prisma.StringFilter<"SocialPosts">): Prisma.SocialPostsWhereInput {
  return { body: contains, provider: { in: provenancesPermitting("full") } };
}
function visibleCommentBody(contains: Prisma.StringFilter<"SocialComments">): Prisma.SocialCommentsWhereInput {
  return { body: contains, provider: { in: provenancesPermitting("full") } };
}

/**
 * Free-text filter over the fields a reader can actually see.
 *
 * Applied in SQL rather than after the fetch, so searching does not silently
 * search only the first page of results.
 */
function postSearch(search: NormalizedSearch): Prisma.SocialPostsWhereInput {
  // Both spellings are matched: a post may have written "$UBER" or "UBER", and
  // the reader means the same thing either way.
  const clauses: Prisma.SocialPostsWhereInput[] = searchTerms(search).flatMap((term) => {
    const contains = { contains: term, mode: "insensitive" as const };
    return [
      visibleTitle(contains),
      visiblePostBody(contains),
      { subreddit: contains },
      { authorHash: contains },
    ];
  });

  // A cashtag the catalog recognizes also matches the stored ASSOCIATION, so
  // "$UBER" finds a post that only ever wrote "Uber".
  for (const symbol of search.tickerSymbols) {
    clauses.push({ tickerLinks: { some: tickerLinkFilter(symbol) }, provider: { in: provenancesWithAnalytics() } });
  }

  return { OR: clauses };
}

/** Kept for the per-ticker feed, which searches a single plain term. */
function postSearchTerm(term: string): Prisma.SocialPostsWhereInput {
  const contains = { contains: term, mode: "insensitive" as const };
  return {
    OR: [
      visibleTitle(contains),
      visiblePostBody(contains),
      { subreddit: contains },
      { authorHash: contains },
      // Searching "NVDA" must also return a post that only ever said "Nvidia".
      // The association is what the reader sees as a badge, so it is what the
      // search has to honour — matching the raw text alone would return a
      // different set than the one on screen.
      { tickerLinks: { some: tickerLinkFilter(term) }, provider: { in: provenancesWithAnalytics() } },
    ],
  };
}

function commentSearch(search: NormalizedSearch): Prisma.SocialCommentsWhereInput {
  const clauses: Prisma.SocialCommentsWhereInput[] = searchTerms(search).flatMap((term) => {
    const contains = { contains: term, mode: "insensitive" as const };
    return [visibleCommentBody(contains), { subreddit: contains }, { authorHash: contains }];
  });
  for (const symbol of search.tickerSymbols) {
    clauses.push({ tickerLinks: { some: tickerLinkFilter(symbol) }, provider: { in: provenancesWithAnalytics() } });
  }
  return { OR: clauses };
}

/** Kept for the per-ticker feed. */
function commentSearchTerm(term: string): Prisma.SocialCommentsWhereInput {
  const contains = { contains: term, mode: "insensitive" as const };
  return {
    OR: [
      visibleCommentBody(contains),
      { subreddit: contains },
      { authorHash: contains },
      { tickerLinks: { some: tickerLinkFilter(term) }, provider: { in: provenancesWithAnalytics() } },
    ],
  };
}

/**
 * Match an association by symbol or company name, but only one strong enough to
 * be displayed — searching must not surface a row whose badge is hidden.
 */
function tickerLinkFilter(term: string) {
  return {
    confidence: { gte: DISPLAY_THRESHOLD },
    tickers: {
      is: {
        OR: [
          { ticker: { equals: term.toUpperCase() } },
          { companyName: { contains: term, mode: "insensitive" as const } },
        ],
      },
    },
  };
}

function postOrder(sort: DiscussionSort): Prisma.SocialPostsOrderByWithRelationInput[] {
  if (sort === "upvotes") return [{ score: "desc" }, { postedAt: "desc" }];
  if (sort === "comments") return [{ commentCount: "desc" }, { postedAt: "desc" }];
  return [{ postedAt: "desc" }];
}

/**
 * ORDER BY for a whitelisted column and direction.
 *
 * `postedAt` is always the tiebreaker so a page is stable when many rows share
 * a vote or comment count — without it, two requests with identical filters
 * could return the same rows in a different order.
 */
function postOrderBy(
  field: SortField,
  direction: SortDirection,
): Prisma.SocialPostsOrderByWithRelationInput[] {
  if (field === "votes") return [{ score: direction }, { postedAt: "desc" }];
  if (field === "comments") return [{ commentCount: direction }, { postedAt: "desc" }];
  return [{ postedAt: direction }];
}

function commentOrderBy(
  field: SortField,
  direction: SortDirection,
): Prisma.SocialCommentsOrderByWithRelationInput[] {
  // Comments carry no comment-count column, so sorting by "comments" falls back
  // to recency rather than pretending to order by a figure that is not stored.
  if (field === "votes") return [{ score: direction }, { postedAt: "desc" }];
  return [{ postedAt: field === "publishedAt" ? direction : "desc" }];
}

type PostRow = Awaited<ReturnType<typeof prisma.socialPosts.findMany>>[number];
type CommentRow = Awaited<ReturnType<typeof prisma.socialComments.findMany>>[number];

/**
 * A Reddit permalink for the row.
 *
 * Prefers the stored `url`. When a source recorded none (some feeds only put
 * the link inside the body — the daily megathread is one), the FIRST real
 * Reddit URL in the text is recovered. This never fabricates a link: it only
 * surfaces one the content already contains, so the Open action opens a page
 * that genuinely exists. Null when neither is present, and the UI then disables
 * the action rather than guessing.
 *
 * Any official Reddit host is accepted — an arbitrary single-label subdomain of
 * reddit.com (`www`, `old`, `np`, `new`, `m`, `i`, `oauth`, and the share host
 * `sh.reddit.com`) plus `redd.it` short links. The trailing `/` after the host
 * is required so a look-alike like `reddit.com.evil.example/…` cannot match.
 *
 * The character class also excludes Markdown link punctuation (`(`, `)`, `[`,
 * `]`) so a self-link written as `[https://…/faq](https://…/faq)` yields the
 * bare URL, never the `…/faq](https://…` residue that made a previous href
 * unnavigable. What survives the regex is then parsed with `URL` and its host
 * re-checked against the allow-list, so nothing but a genuine Reddit URL is ever
 * returned.
 */
const REDDIT_URL =
  /https?:\/\/(?:(?:[a-z0-9-]+\.)?reddit\.com|redd\.it)\/[^\s<>"'()[\]]+/i;
function isOfficialRedditHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "reddit.com" || h === "redd.it" || h.endsWith(".reddit.com");
}
export function resolvePermalink(url: string | null, body: string | null): string | null {
  if (url && url.trim()) return url;
  const match = body?.match(REDDIT_URL);
  if (!match) return null;
  // Trim any trailing prose punctuation glued to the URL by the surrounding
  // text before validating it as a real, navigable link.
  const candidate = match[0].replace(/[.,;:!?'")\]}>]+$/, "");
  try {
    const parsed = new URL(candidate);
    return isOfficialRedditHost(parsed.hostname) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/** The presentation fields every Discussion item carries, from one decision. */
function presentationFields(shown: PresentedContent) {
  return {
    displayMode: shown.displayMode,
    isTruncated: shown.isTruncated,
    previewOmitted: shown.previewOmitted,
    ...(shown.body !== undefined ? { body: shown.body } : {}),
  };
}

/**
 * A post as the public may see it, or NULL when its provenance is not cleared
 * for display — the caller drops it. Built field by field from the policy's
 * decision; the stored row is never spread into the response.
 *
 * Ticker badges and the sentiment badge are DERIVED from the text, so they are
 * shown only where analytics are permitted for the item's provenance.
 */
export function normalizePost(
  row: PostRow,
  symbol: string,
  tickers: TickerBadge[] = [],
): DiscussionPost | null {
  const shown = presentContent({
    kind: "post",
    provenance: row.provider,
    title: row.title,
    body: row.body,
    authorHandle: toAuthorHandle(row.authorHash),
  });
  if (!shown) return null;
  const derived = analyticsAllowedFor(row.provider);
  // Ready to use by the client, which never assembles a URL itself.
  const link = safeRedditLink(resolvePermalink(row.url, row.body));
  return {
    id: row.externalId,
    ticker: symbol.toUpperCase(),
    subreddit: row.subreddit ?? "",
    author: shown.authorHandle,
    title: shown.title,
    preview: shown.preview,
    ...presentationFields(shown),
    upvotes: row.score,
    commentCount: row.commentCount,
    sentiment: derived ? toSentiment(row.stance) : null,
    tickers: derived ? tickers : [],
    flairText: row.flairText,
    redditUrl: link,
    permalink: link,
    createdAt: (row.postedAt ?? row.fetchedAt).toISOString(),
  };
}

/**
 * Resolve a page of comments to their parent post and parent comment.
 *
 * TWO QUERIES FOR THE WHOLE PAGE, never one per row. A feed page holds ~25
 * comments; resolving each one individually would turn a single feed request
 * into fifty round trips against a pooled connection, which is how a read path
 * that "only does a small join" becomes the slowest thing in the product.
 *
 * NOTHING HERE CALLS A PROVIDER. Both lookups are local reads against content
 * already ingested. A parent that was never ingested resolves to null and the
 * client omits that line — the one thing this must never do is fetch from
 * Reddit to fill a gap, because that would put an upstream request on a user
 * action.
 *
 * The post side matches on `reddit_id` with its prefix stripped as well as on
 * `external_id`, because those two disagree for historical rows: content stored
 * by the metered provider carries a content-hash `external_id` and the real
 * Reddit id only in `reddit_id`. Matching on one alone silently finds nothing
 * for everything ingested before the archive migration.
 */
export async function resolveCommentContext(
  rows: readonly CommentRow[],
): Promise<Map<string, DiscussionCommentContext>> {
  const out = new Map<string, DiscussionCommentContext>();
  if (rows.length === 0) return out;

  const postIds = [...new Set(rows.map((r) => r.postExternalId).filter((v): v is string => !!v))];
  const parentIds = [
    ...new Set(rows.map((r) => r.parentCommentId).filter((v): v is string => !!v)),
  ];

  const [posts, parents] = await Promise.all([
    postIds.length > 0
      ? prisma.socialPosts.findMany({
          where: {
            OR: [
              { externalId: { in: postIds } },
              { redditId: { in: postIds.map((id) => `t3_${id}`) } },
            ],
          },
          select: { externalId: true, redditId: true, title: true, url: true, body: true, provider: true },
        })
      : Promise.resolve([]),
    parentIds.length > 0
      ? prisma.socialComments.findMany({
          where: { externalId: { in: parentIds } },
          select: {
            externalId: true,
            authorHash: true,
            body: true,
            url: true,
            redditId: true,
            provider: true,
          },
        })
      : Promise.resolve([]),
  ]);

  // Index by BOTH keys so a lookup succeeds whichever convention the row used.
  const postByKey = new Map<string, (typeof posts)[number]>();
  for (const post of posts) {
    postByKey.set(post.externalId, post);
    const bare = post.redditId?.replace(/^t\d_/, "");
    if (bare) postByKey.set(bare, post);
  }

  const parentByKey = new Map(parents.map((c) => [c.externalId, c]));

  for (const row of rows) {
    const post = row.postExternalId ? postByKey.get(row.postExternalId) : undefined;
    const parent = row.parentCommentId ? parentByKey.get(row.parentCommentId) : undefined;

    // Each parent is presented under ITS OWN provenance: a comment cleared for
    // display does not carry its thread's title or its parent's text with it.
    const shownPost = post
      ? presentContent({ kind: "post", provenance: post.provider, title: post.title, body: post.body })
      : null;
    const shownParent = parent
      ? presentContent({
          kind: "comment",
          provenance: parent.provider,
          body: parent.body,
          authorHandle: toAuthorHandle(parent.authorHash),
        })
      : null;
    const postUrl = post ? safeRedditLink(resolvePermalink(post.url, post.body)) : null;
    out.set(row.externalId, {
      // An empty title is not a title. Posts store "" when the source had none,
      // and rendering a "POST:" line with nothing after it is worse than none.
      postTitle: shownPost?.title && shownPost.title.trim().length > 0 ? shownPost.title : null,
      postUrl: shownPost ? postUrl : null,
      parent: parent && shownParent
        ? {
            id: parent.externalId,
            author: shownParent.authorHandle,
            preview: shownParent.preview,
            redditUrl: safeRedditLink(
              canonicalCommentUrl(resolvePermalink(parent.url, parent.body), postUrl, parent.redditId),
            ),
          }
        : null,
    });
  }

  return out;
}

/** The context of a comment whose parents were not resolved. */
export const EMPTY_COMMENT_CONTEXT: DiscussionCommentContext = {
  postTitle: null,
  postUrl: null,
  parent: null,
};

/** A comment as the public may see it, or NULL (dropped). See normalizePost. */
export function normalizeComment(
  row: CommentRow,
  symbol: string,
  tickers: TickerBadge[] = [],
  parentUrl: string | null = null,
  context: DiscussionCommentContext = EMPTY_COMMENT_CONTEXT,
): DiscussionComment | null {
  const shown = presentContent({
    kind: "comment",
    provenance: row.provider,
    body: row.body,
    authorHandle: toAuthorHandle(row.authorHash),
  });
  if (!shown) return null;
  const derived = analyticsAllowedFor(row.provider);
  return {
    id: row.externalId,
    ticker: symbol.toUpperCase(),
    // Null unless the source recorded the parent — reported honestly rather
    // than guessed from the URL.
    postId: row.postExternalId,
    // Resolved by `resolveCommentContext` for a whole page at once. Defaults to
    // all-null rather than throwing, so a caller that has not resolved context
    // renders a comment without it instead of failing the request.
    context,
    subreddit: row.subreddit ?? "",
    author: shown.authorHandle,
    preview: shown.preview,
    ...presentationFields(shown),
    score: row.score,
    // `social_comments` has no reply-count column; null means "not recorded",
    // and the UI omits the figure rather than printing 0.
    replyCount: null,
    sentiment: derived ? toSentiment(row.stance) : null,
    tickers: derived ? tickers : [],
    flairText: row.flairText,
    // The comment's own permalink when one was stored; otherwise the parent
    // thread, which is the right page rather than a fabricated anchor.
    redditUrl: safeRedditLink(
      canonicalCommentUrl(resolvePermalink(row.url, row.body), parentUrl, row.redditId),
    ),
    permalink: safeRedditLink(resolvePermalink(row.url, row.body)),
    createdAt: (row.postedAt ?? row.fetchedAt).toISOString(),
  };
}

export type GlobalDiscussionQuery = {
  subreddits?: string[];
  contentType?: ContentType;
  /** Which recurring thread, when contentType is `daily_discussion`. */
  discussionType?: DiscussionThreadType;
  /** Sortable column, whitelisted. Defaults to newest-first. */
  sortField?: SortField;
  sortDirection?: SortDirection;
  sentiment?: SentimentFilter;
  /** Inclusive lower/upper bounds on `postedAt`. */
  from?: Date;
  to?: Date;
  search?: string;
  sort?: DiscussionSort;
  limit?: number;
};

export type FeedItem =
  | ({ kind: "post" } & DiscussionPost)
  | ({ kind: "comment" } & DiscussionComment);

/** Which daily thread the feed is currently showing, when that filter is on. */
export type DailyDiscussionThread = {
  postId: string;
  title: string;
  createdAt: string;
};

export type GlobalDiscussionResult = {
  items: FeedItem[];
  meta: {
    contentType: ContentType;
    sentiment: SentimentFilter;
    sort: DiscussionSort;
    subreddits: string[] | null;
    from: string | null;
    to: string | null;
    search: string | null;
    postCount: number;
    commentCount: number;
    providers: string[];
    isMock: boolean;
    latestAt: string | null;
    /**
     * Present only for `daily_discussion`. Null means the filter is on but no
     * thread was found inside the window — the UI says so rather than quietly
     * falling back to ordinary content.
     */
    dailyDiscussion?: DailyDiscussionThread | null;
    /**
     * The current r/wallstreetbets daily megathread, resolved on EVERY global
     * request (not just in daily mode) so the feed can show its compact
     * "SOURCE THREAD:" line over any filter. Null when none is indexed inside
     * the window — the line is then omitted rather than invented.
     */
    sourceThread?: DailyDiscussionThread | null;
    /**
     * Which recurring thread the feed resolved. Present in daily mode even when
     * no thread was found, so the client can name the missing one.
     */
    discussionType?: DiscussionThreadType;
  };
};

/**
 * The newest r/wallstreetbets daily thread inside the window.
 *
 * ONE thread, never several. Merging two days of megathread would produce a
 * feed with no coherent subject and a "source thread" label that lies about
 * half its rows. The "tomorrow" thread appears the previous evening and a
 * weekend thread spans two days, which is why the window is 48 hours rather
 * than a calendar day.
 *
 * Returns null rather than falling back to a regular post: an empty daily feed
 * is a true statement, a feed of unrelated posts labelled "daily discussion" is
 * not.
 */
export async function findLatestDailyDiscussionThread(
  now: Date = new Date(),
  threadType: DiscussionThreadType = "DAILY",
): Promise<DailyDiscussionThread | null> {
  // WEEKEND threads live longer than the weekday window: one is posted on
  // Friday evening and is still the active thread on Sunday night. Using the
  // weekday window would make the weekend feed empty for most of the weekend.
  const hours = threadType === "WEEKEND" ? 96 : DAILY_DISCUSSION_WINDOW_HOURS;
  const since = new Date(now.getTime() - hours * 60 * 60 * 1000);

  const row = await prisma.socialPosts.findFirst({
    where: {
      postCategory: "DAILY_DISCUSSION",
      discussionThreadType: threadType,
      subreddit: DAILY_DISCUSSION_SUBREDDIT,
      postedAt: { gte: since },
    },
    orderBy: { postedAt: "desc" },
    select: {
      externalId: true,
      redditId: true,
      title: true,
      provider: true,
      postedAt: true,
      fetchedAt: true,
    },
  });
  if (!row) return null;
  // The thread's title is Reddit content like any other: shown only as the
  // policy allows for the thread's own provenance, and the thread is not
  // reported at all when that provenance is not cleared for display.
  const shown = presentContent({ kind: "post", provenance: row.provider, title: row.title });
  if (!shown) return null;

  return {
    // THE REDDIT ID, NOT THE ROW'S external_id.
    //
    // This is what comments actually point at. `social_comments.post_external_id`
    // holds the parent's BARE Reddit id, while `social_posts.external_id` holds
    // whatever the ingesting provider used as its key — and for everything
    // collected by the metered provider that is a CONTENT HASH (`mc_…`), not a
    // Reddit id at all. Returning `external_id` therefore produced a thread
    // identifier that no comment could ever match, and the Daily Discussion feed
    // silently returned zero rows while thousands of its comments sat in the
    // table. Measured on the live database: 0 comments matched the megathread's
    // `external_id`, 1,952 matched its bare `reddit_id`.
    //
    // The fallback is not dead code: content ingested from the archive keys
    // `external_id` on the bare Reddit id already, so the two agree there and
    // either value works.
    postId: bareRedditId(row.redditId) ?? row.externalId,
    title: shown.title ?? "",
    createdAt: (row.postedAt ?? row.fetchedAt).toISOString(),
  };
}

/** `t3_1wdr1cq` → `1wdr1cq`. The form a comment's `post_external_id` uses. */
function bareRedditId(value: string | null | undefined): string | null {
  if (!value) return null;
  const bare = value.replace(/^t\d_/, "").trim();
  return bare.length > 0 ? bare : null;
}

/**
 * THE GLOBAL FEED — every tracked community, posts and comments interleaved.
 *
 * Reads the same worker-written tables as the per-ticker feed, so opening the
 * page costs no upstream request however many people have it open.
 *
 * `stance` is the sentiment column: it is the classifier's read of the author's
 * position, which is what the badges show. `sentiment` (positive/negative) is a
 * different axis and is deliberately not what this filter uses.
 */
export async function readGlobalDiscussion(
  query: GlobalDiscussionQuery = {},
): Promise<GlobalDiscussionResult> {
  // Counted so "Discussion costs no provider request" is a number, not a claim:
  // compare this against databento_requests on /health/metrics.
  increment("discussion_queries");
  const contentType: ContentType = query.contentType ?? "all";
  const sentiment: SentimentFilter = query.sentiment ?? "all";
  const sort: DiscussionSort = query.sort ?? "newest";
  const limit = Math.min(MAX_FEED_LIMIT, Math.max(1, query.limit ?? DEFAULT_FEED_LIMIT));
  const term = query.search?.trim() || undefined;

  // DAILY DISCUSSION resolves to one thread, then to that thread's comments.
  // Everything below treats it as "comments, with an extra WHERE" — the filter
  // is applied in SQL, so ordering, counts and any future pagination stay
  // correct instead of being trimmed from an already-fetched page.
  const dailyMode = contentType === "daily_discussion";
  // Resolved once for BOTH jobs: it scopes the feed in daily mode, and it is
  // always reported as `sourceThread` so the compact source line renders over
  // any filter. One indexed query either way.
  const sortField: SortField = query.sortField ?? "publishedAt";
  const sortDirection: SortDirection = query.sortDirection ?? "desc";

  // The catalog decides which cashtags are real securities, so "$UBER" becomes
  // a ticker search while "$100" stays literal text. Read once per request.
  const catalog = term ? await loadTickerCatalog() : null;
  const normalizedSearch: NormalizedSearch | null = term
    ? normalizeSearchQuery(term, (symbol) => catalog!.bySymbol.has(symbol))
    : null;

  // WHICH recurring thread the reader asked for. Defaults to the everyday one.
  const threadType: DiscussionThreadType = query.discussionType ?? "DAILY";
  const latestDaily = await findLatestDailyDiscussionThread(new Date(), threadType);
  const dailyThread = dailyMode ? latestDaily : null;

  const base = {
    // The community picker is ignored in daily mode: the thread IS the scope,
    // and honouring both would silently return nothing whenever the reader had
    // any other subreddit selected.
    ...(!dailyMode && query.subreddits && query.subreddits.length > 0
      ? { subreddit: { in: query.subreddits } }
      : {}),
    // Sentiment is derived: filtering on it is only offered over rows whose
    // provenance is permitted analytics, or the filter would reveal it.
    ...(sentiment !== "all" ? { stance: sentiment, provider: { in: provenancesWithAnalytics() } } : {}),
    ...(query.from || query.to
      ? {
          postedAt: {
            ...(query.from ? { gte: query.from } : {}),
            ...(query.to ? { lte: query.to } : {}),
          },
        }
      : {}),
  };

  // Daily mode returns comments only — the container post is never a row in
  // the feed, and the POSTS filter has no meaning here.
  const wantPosts = contentType === "all" || contentType === "post";
  const wantComments = contentType === "all" || contentType === "comment" || dailyMode;

  // The filter is on but nothing was indexed inside the window: return an empty
  // feed and say which thread is missing, rather than showing unrelated rows.
  if (dailyMode && !dailyThread) {
    return {
      items: [],
      meta: {
        contentType,
        sentiment,
        sort,
        // Daily mode is scoped to one community whether or not a thread was
        // found; saying null here would imply "all communities".
        subreddits: [DAILY_DISCUSSION_SUBREDDIT],
        from: query.from?.toISOString() ?? null,
        to: query.to?.toISOString() ?? null,
        search: term ?? null,
        postCount: 0,
        commentCount: 0,
        providers: [],
        isMock: false,
        latestAt: null,
        dailyDiscussion: null,
        // Reported even when empty, so the client can say WHICH thread is
        // missing instead of a bare "no results".
        discussionType: threadType,
        sourceThread: latestDaily,
      },
    };
  }

  const [postRows, commentRows] = await Promise.all([
    wantPosts
      ? prisma.socialPosts.findMany({
          where: normalizedSearch ? { AND: [base, postSearch(normalizedSearch)] } : base,
          // Sorting happens in the DATABASE, over the whole filtered set — not
          // over the rows a page happened to fetch.
          orderBy: postOrderBy(sortField, sortDirection),
          take: limit,
        })
      : Promise.resolve([]),
    wantComments
      ? prisma.socialComments.findMany({
          where: (() => {
            // The parent link is what makes this a real relation rather than a
            // title heuristic: only comments whose stored parent IS the
            // resolved thread are returned.
            const scoped = dailyThread
              ? { AND: [base, { postExternalId: dailyThread.postId }] }
              : base;
            return normalizedSearch
              ? { AND: [scoped, commentSearch(normalizedSearch)] }
              : scoped;
          })(),
          orderBy: commentOrderBy(sortField, sortDirection),
          take: limit,
        })
      : Promise.resolve([]),
  ]);

  // A ticker is needed to shape an item; the first tagged symbol is the one the
  // card links to, and an untagged item keeps an empty symbol rather than being
  // dropped — it is still discussion.
  const primary = (tickers: string[] | null) => tickers?.[0]?.toUpperCase() ?? "";

  // Two queries for the whole page, not one per card. Only associations at or
  // above the display threshold come back — the filter is in SQL, so a weak
  // match cannot reach a response by being forgotten in a later branch.
  const [postBadges, commentBadges] = await Promise.all([
    badgesForPosts(postRows.map((r) => r.id), DISPLAY_THRESHOLD),
    badgesForComments(commentRows.map((r) => r.id), DISPLAY_THRESHOLD),
  ]);

  // Parent post + parent comment for the whole page in two queries. Resolved
  // HERE rather than in the client, so a comment arrives already readable and
  // no user action can trigger a lookup.
  const commentContext = await resolveCommentContext(commentRows);

  // An item whose provenance is not cleared for display is dropped HERE, before
  // anything else can serialize it.
  const items: FeedItem[] = [
    ...postRows.flatMap((r) => {
      const post = normalizePost(r, primary(r.tickers), postBadges.get(r.id) ?? []);
      return post ? [{ kind: "post" as const, ...post }] : [];
    }),
    ...commentRows.flatMap((r) => {
      const comment = normalizeComment(
        r,
        primary(r.tickers),
        commentBadges.get(r.id) ?? [],
        null,
        commentContext.get(r.externalId) ?? EMPTY_COMMENT_CONTEXT,
      );
      return comment ? [{ kind: "comment" as const, ...comment }] : [];
    }),
  ];

  // Posts and comments are fetched separately, so the merged list is re-sorted
  // once here rather than trusting two independent orderings.
  const dir = sortDirection === "asc" ? -1 : 1;
  items.sort((a, b) => {
    if (sortField === "votes") {
      const av = (a.kind === "post" ? a.upvotes : a.score) ?? -1;
      const bv = (b.kind === "post" ? b.upvotes : b.score) ?? -1;
      if (av !== bv) return (bv - av) * dir;
    }
    if (sortField === "comments") {
      const av = a.kind === "post" ? (a.commentCount ?? -1) : -1;
      const bv = b.kind === "post" ? (b.commentCount ?? -1) : -1;
      if (av !== bv) return (bv - av) * dir;
    }
    return b.createdAt.localeCompare(a.createdAt) * dir;
  });


  const trimmed = items.slice(0, limit);
  const providers = [
    ...new Set(
      [...postRows, ...commentRows].map((r) => r.provider).filter((p): p is string => Boolean(p)),
    ),
  ];
  const instants = trimmed.map((i) => i.createdAt).sort();

  return {
    items: trimmed,
    meta: {
      contentType,
      sentiment,
      sort,
      subreddits: dailyMode
        ? [DAILY_DISCUSSION_SUBREDDIT]
        : query.subreddits && query.subreddits.length > 0
          ? query.subreddits
          : null,
      from: query.from?.toISOString() ?? null,
      to: query.to?.toISOString() ?? null,
      search: term ?? null,
      postCount: trimmed.filter((i) => i.kind === "post").length,
      commentCount: trimmed.filter((i) => i.kind === "comment").length,
      providers,
      isMock: providers.length > 0 && providers.every((p) => p === "mock"),
      latestAt: instants.length > 0 ? instants[instants.length - 1] : null,
      ...(dailyMode ? { dailyDiscussion: dailyThread, discussionType: threadType } : {}),
      sourceThread: latestDaily,
    },
  };
}

/** The initial feed for one ticker. Public — no session required. */
export async function readDiscussion(query: DiscussionQuery): Promise<DiscussionSnapshot> {
  // Counted so "Discussion costs no provider request" is a number, not a claim:
  // compare this against databento_requests on /health/metrics.
  increment("discussion_queries");
  const symbol = query.symbol.toUpperCase();
  const sort: DiscussionSort = query.sort ?? "newest";
  const limit = Math.min(MAX_FEED_LIMIT, Math.max(1, query.limit ?? DEFAULT_FEED_LIMIT));
  const term = query.search?.trim() || undefined;
  const base = tickerWhere(symbol, query.subreddits, query.since);

  const [postRows, commentRows] = await Promise.all([
    prisma.socialPosts.findMany({
      where: term ? { AND: [base, postSearchTerm(term)] } : base,
      orderBy: postOrder(sort),
      take: limit,
    }),
    prisma.socialComments.findMany({
      where: term ? { AND: [base, commentSearchTerm(term)] } : base,
      // Comments are always newest-first: the right column is a live ticker
      // tape, and re-ranking it by score would stop it being one.
      orderBy: [{ postedAt: "desc" }],
      take: limit,
    }),
  ]);

  // The per-ticker tab gets the same badges as the global feed — a post about
  // NVDA and AMD shows both there too, not just the symbol whose page you are on.
  const [postBadges, commentBadges] = await Promise.all([
    badgesForPosts(postRows.map((r) => r.id), DISPLAY_THRESHOLD),
    badgesForComments(commentRows.map((r) => r.id), DISPLAY_THRESHOLD),
  ]);

  const commentContext = await resolveCommentContext(commentRows);

  const posts = postRows
    .map((r) => normalizePost(r, symbol, postBadges.get(r.id) ?? []))
    .filter((p): p is DiscussionPost => p !== null);
  const comments = commentRows
    .map((r) =>
      normalizeComment(
        r,
        symbol,
        commentBadges.get(r.id) ?? [],
        null,
        commentContext.get(r.externalId) ?? EMPTY_COMMENT_CONTEXT,
      ),
    )
    .filter((c): c is DiscussionComment => c !== null);

  const providers = [
    ...new Set(
      [...postRows, ...commentRows]
        .map((r) => r.provider)
        .filter((p): p is string => Boolean(p)),
    ),
  ];

  const instants = [...posts, ...comments].map((i) => i.createdAt).sort();

  return {
    posts,
    comments,
    meta: {
      ticker: symbol,
      sort,
      subreddits: query.subreddits && query.subreddits.length > 0 ? query.subreddits : null,
      since: query.since ? query.since.toISOString() : null,
      search: term ?? null,
      postCount: posts.length,
      commentCount: comments.length,
      providers,
      isMock: providers.length > 0 && providers.every((p) => p === "mock"),
      latestAt: instants.length > 0 ? instants[instants.length - 1] : null,
    },
  };
}
