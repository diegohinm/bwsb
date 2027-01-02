/**
 * WHAT EACH REDDIT UPSTREAM CAN ACTUALLY DO — documented facts, not hopes.
 *
 * Every capability, price and limit here was read from the provider's own
 * documentation on 2026-12-29 (URLs in `docs`). Where the documentation was
 * ambiguous, only summarised, or could not be read at all, the operation is
 * marked `partial` or `unverified` instead of being filled in from memory.
 * `unverified` operations are NEVER eligible: the manager will not send a
 * request whose contract nobody has confirmed (see `isOperationEligible`).
 *
 * Nothing in this file performs I/O. It is the input to provider selection and
 * to the health report, and it is the place to update when a provider changes
 * its contract — not the adapters, which only implement what is written here.
 */

export const REDDIT_SOURCE_IDS = [
  "arctic_shift",
  "pullpush",
  "fetchlayer",
  "socialtap",
  "scrapecreators",
  "mindcase",
] as const;

export type RedditSourceId = (typeof REDDIT_SOURCE_IDS)[number];

export function isRedditSourceId(value: string): value is RedditSourceId {
  return (REDDIT_SOURCE_IDS as readonly string[]).includes(value);
}

/**
 * The exact default order the product requires, used when
 * REDDIT_PROVIDER_PRIORITY is unset or empty. Mindcase is deliberately absent.
 *
 * Order is preference, not permission: a provider still serves only an
 * operation its capabilities and verified contract cover, and only when it is
 * enabled, funded and within the shared budget. SocialTap ahead of FetchLayer
 * therefore changes nothing for the subreddit-wide comment feed, which
 * SocialTap does not have.
 */
export const DEFAULT_REDDIT_PROVIDER_PRIORITY: readonly RedditSourceId[] = [
  "arctic_shift",
  "pullpush",
  "socialtap",
  "fetchlayer",
  "scrapecreators",
];

/** How sure we are that an operation's request/response contract is what we coded. */
export type ContractStatus = "verified" | "partial" | "unverified";

export type RedditOperation =
  /** Newest posts of one subreddit, by publication time. */
  | "subredditPosts"
  /** Newest comments across a whole subreddit (not per thread). */
  | "subredditComments"
  /** Comments of one known thread. */
  | "postComments"
  /** Arbitrary past time windows (historical recovery). */
  | "historicalWindow";

export type RedditCapabilities = {
  recentSubredditPosts: boolean;
  recentSubredditComments: boolean;
  subredditWideComments: boolean;
  postComments: boolean;
  historicalQueries: boolean;
  timestampPagination: boolean;
  cursorPagination: boolean;
  postIds: boolean;
  commentIds: boolean;
  parentCommentIds: boolean;
  authorUsernames: boolean;
  publicationTimestamps: boolean;
  updatedContent: boolean;
  deletedContent: boolean;
  scores: boolean;
  subredditFilter: boolean;
  /** Can find `!banbet` commands — needs subreddit-wide comments. */
  banbetCommandDetection: boolean;
  /** Can fetch one bot's replies — needs an author filter. */
  botResponseRetrieval: boolean;
};

export type BillingModel =
  | { kind: "free" }
  | {
      kind: "per_page" | "per_request" | "per_credit" | "per_record";
      /** USD per billable unit at the documented pay-as-you-go rate. */
      unitPriceUsd: number;
      /** Records per billable page, when the unit is a page. */
      recordsPerUnit?: number;
      /** What the docs say about failed / empty responses. */
      failedRequestsBilled: boolean;
      emptyResponsesBilled: boolean;
      freeCredits: number;
      plans: string[];
      /** Where the provider reports what it actually charged, if anywhere. */
      usageReporting: string;
    };

export type RedditSourceCatalogEntry = {
  id: RedditSourceId;
  displayName: string;
  paid: boolean;
  /**
   * Every billable unit must be covered by credits bought in advance (prepaid
   * packs/top-ups) or units included in a subscription; there is no post-paid
   * overage. The ledger refuses a request the remaining credits cannot cover.
   */
  creditFunded?: boolean;
  /** Pages, returned in this order within a window. */
  order: "asc" | "desc";
  capabilities: RedditCapabilities;
  contracts: Record<RedditOperation, ContractStatus>;
  billing: BillingModel;
  /** Max records per page, per the docs (null when not stated). */
  pageSize: { posts: number | null; comments: number | null };
  rateLimits: string;
  historicalCoverage: string;
  latency: string;
  commercialUse: string;
  storageRestrictions: string;
  knownLimitations: string[];
  docs: string[];
};

const NONE: RedditCapabilities = {
  recentSubredditPosts: false,
  recentSubredditComments: false,
  subredditWideComments: false,
  postComments: false,
  historicalQueries: false,
  timestampPagination: false,
  cursorPagination: false,
  postIds: false,
  commentIds: false,
  parentCommentIds: false,
  authorUsernames: false,
  publicationTimestamps: false,
  updatedContent: false,
  deletedContent: false,
  scores: false,
  subredditFilter: false,
  banbetCommandDetection: false,
  botResponseRetrieval: false,
};

export const REDDIT_SOURCE_CATALOG: Record<RedditSourceId, RedditSourceCatalogEntry> = {
  arctic_shift: {
    id: "arctic_shift",
    displayName: "Arctic Shift",
    paid: false,
    order: "asc",
    capabilities: {
      ...NONE,
      recentSubredditPosts: true,
      recentSubredditComments: true,
      subredditWideComments: true,
      postComments: true,
      historicalQueries: true,
      timestampPagination: true,
      postIds: true,
      commentIds: true,
      parentCommentIds: true,
      authorUsernames: true,
      publicationTimestamps: true,
      // An archive snapshot: later edits and score changes are not re-fetched.
      updatedContent: false,
      // Deleted bodies arrive as "[deleted]"/"[removed]" text when indexed after removal.
      deletedContent: true,
      scores: true,
      subredditFilter: true,
      banbetCommandDetection: true,
      botResponseRetrieval: true,
    },
    contracts: {
      subredditPosts: "verified",
      subredditComments: "verified",
      postComments: "verified",
      historicalWindow: "verified",
    },
    billing: { kind: "free" },
    pageSize: { posts: 100, comments: 100 },
    rateLimits:
      "No numeric limit published; this codebase paces requests (ARCTIC_SHIFT_REQUEST_DELAY_MS) and honours Retry-After.",
    historicalCoverage: "Full archive by created_utc window (after/before, epoch seconds, exclusive after).",
    latency:
      "Measured per page as retrieved_on − created_utc (median). Archive has stalled before (no WSB data after 2026-12-17).",
    commercialUse: "UNVERIFIED — free community service; terms not re-checked in this change.",
    storageRestrictions: "UNVERIFIED.",
    knownLimitations: [
      "Outage since 2026-12-17: HTTP 500 'Technical difficulties' and 301 redirect loops (diagnostic 2026-12-29).",
      "fields= rejects permalink/name/ups (hard 400).",
    ],
    docs: ["https://arctic-shift.photon-reddit.com"],
  },

  pullpush: {
    id: "pullpush",
    displayName: "PullPush",
    paid: false,
    order: "asc",
    // NOTHING is claimed: the official docs (https://pullpush.io/) answered 403
    // to the documentation fetch on 2026-12-29 and were not read. Every
    // capability stays false and every contract unverified until they are.
    capabilities: { ...NONE },
    contracts: {
      subredditPosts: "unverified",
      subredditComments: "unverified",
      postComments: "unverified",
      historicalWindow: "unverified",
    },
    billing: { kind: "free" },
    pageSize: { posts: null, comments: null },
    rateLimits: "UNVERIFIED (documentation not readable).",
    historicalCoverage: "UNVERIFIED.",
    latency: "UNVERIFIED.",
    commercialUse: "UNVERIFIED.",
    storageRestrictions: "UNVERIFIED.",
    knownLimitations: [
      "Docs at https://pullpush.io/ returned 403 to the automated documentation fetch; api.pullpush.io/ only points to them.",
      "No request code exists for this provider until the contract is read and recorded here.",
    ],
    docs: ["https://pullpush.io/", "https://api.pullpush.io/"],
  },

  fetchlayer: {
    id: "fetchlayer",
    displayName: "FetchLayer",
    paid: true,
    creditFunded: true,
    order: "desc",
    capabilities: {
      ...NONE,
      recentSubredditPosts: true,
      recentSubredditComments: true,
      subredditWideComments: true,
      postComments: true,
      // Listings reach ~the newest 1,000 items; createdAfter/createdBefore exist on posts only.
      historicalQueries: false,
      timestampPagination: true,
      cursorPagination: true,
      postIds: true,
      commentIds: true,
      // NOT on the subreddit-wide feed: /community-comments returns
      // parentFullname = null (verified live 2027-01-02: 100 of 100), so continuous comment
      // ingestion stores replies unthreaded. Only a /post thread fetch carries
      // parents. Not an eligibility requirement (see capabilityRequirementsMet).
      parentCommentIds: false,
      authorUsernames: true,
      publicationTimestamps: true,
      updatedContent: true,
      deletedContent: true,
      scores: true,
      subredditFilter: true,
      banbetCommandDetection: true,
      botResponseRetrieval: false,
    },
    contracts: {
      // OpenAPI read verbatim: POST /community-posts {subreddit, sort, createdAfter, createdBefore, after, pages, limit}.
      subredditPosts: "verified",
      // /community-comments: {subreddit, pages, after} verified live 2027-01-02 (25 per credit,
      // cursor walk works, `before` ignored). Kept "partial": it has no time filter, so a
      // window is reached only by walking back from the newest page.
      subredditComments: "partial",
      // /post sort=new verified live: parents present, but a newest-branch snapshot only.
      postComments: "partial",
      historicalWindow: "unverified",
    },
    billing: {
      kind: "per_page",
      unitPriceUsd: 1.99 / 1000,
      recordsPerUnit: 25,
      failedRequestsBilled: false,
      // The docs say empty is free; live, an empty /community-posts page billed 1 credit
      // and reported pagesScraped: 1 (2027-01-02). The adapter settles what it reports.
      emptyResponsesBilled: true,
      freeCredits: 30,
      plans: ["Pay as you go $1.99 / 1,000 credits (never expire)", "Starter $25/month, 15,000 requests"],
      usageReporting:
        "pagesScraped in the response body (1 credit per page; absent on /post). Balance: GET /fetchlayer/me/credits (free).",
    },
    pageSize: { posts: 25, comments: 25 },
    rateLimits: "Self-serve plans: no fixed limit; 429 with Retry-After on trial/enterprise limits.",
    historicalCoverage: "About the newest 1,000 posts per listing; no multi-year archive.",
    latency: "Live fetch; /community-posts has a 45 s budget and may return partial=true.",
    commercialUse: "Allowed ('primarily intended for … commercial use'); attribution required.",
    storageRestrictions: "Provider stores nothing; customer is responsible for storage and redistribution.",
    knownLimitations: [
      "/community-comments: newest first and no sort/time parameter per a SUMMARY of the OpenAPI file (not verbatim); the adapter walks the cursor from newest and stops at the window start.",
      "/community-comments: parentFullname is always null on that route (verified live: 100 of 100) — replies are stored without their parent comment id.",
      "createdAfter is inclusive ('at or after'); createdBefore is exclusive and only valid with sort=new.",
      "No fetch by Reddit id.",
      "Live 2027-01-02: /community-comments ignores `before` (a 39-min-old pivot still returned the newest 25) and has no timestamp filter, so no 'newer than checkpoint' request exists; every call bills the newest page.",
      "Live: limit=50 returned 50 comments for 2 credits; no more than 25 records per credit on any route.",
      "Live: /post sort=new pages=2 on a megathread billed 1 credit for 37 comments (all with parents) spanning 4 minutes, with 2,450 left in moreComments: thread coverage is a newest snapshot, not the thread.",
      "The JSON feed (before= on /new paths) needs a dashboard feed token; not configured, not tested, same 1 credit per 25.",
    ],
    docs: [
      "https://fetchlayer.dev/documentation/reddit/endpoints",
      "https://fetchlayer.dev/documentation/reddit/openapi/community.json",
      "https://fetchlayer.dev/documentation/reddit/openapi/content.json",
      "https://fetchlayer.dev/pricing",
      "https://fetchlayer.dev/terms",
    ],
  },

  socialtap: {
    id: "socialtap",
    displayName: "SocialTap",
    paid: true,
    creditFunded: true,
    order: "desc",
    capabilities: {
      ...NONE,
      recentSubredditPosts: true,
      // search_comments needs a text query and returns 10 per page: not a subreddit feed.
      recentSubredditComments: false,
      subredditWideComments: false,
      postComments: true,
      historicalQueries: false,
      cursorPagination: true,
      postIds: true,
      commentIds: true,
      parentCommentIds: true,
      authorUsernames: true,
      publicationTimestamps: true,
      updatedContent: true,
      deletedContent: true,
      scores: true,
      subredditFilter: true,
      banbetCommandDetection: false,
      botResponseRetrieval: false,
    },
    contracts: {
      // The docs disagree on "new" vs "newest"; live 2027-01-02 both were accepted (23 posts, 1 credit).
      subredditPosts: "partial",
      subredditComments: "unverified",
      // /comments verified live: t1_ ids, parent_id, post_id, author, published_at, since honoured,
      // but the newest page is not a chronological listing (missed 8 of 25 comments FetchLayer saw).
      postComments: "partial",
      historicalWindow: "unverified",
    },
    billing: {
      kind: "per_credit",
      // Basic pack: 10,000 credits for $29. Cheaper packs/plans exist; configurable.
      unitPriceUsd: 29 / 10_000,
      recordsPerUnit: 25,
      failedRequestsBilled: false,
      emptyResponsesBilled: true,
      freeCredits: 100,
      plans: [
        "Packs: 1k $14, 10k $29, 30k $59, 250k $379, 2M $1,499",
        "Monthly: Starter 20k $29, Growth 60k $79, Scale 200k $225",
      ],
      usageReporting: "meta.credits_charged / x-credits-charged and x-credits-remaining headers.",
    },
    // Docs say comments up to 200; live, limit=200 was ignored and every page held <= 25.
    pageSize: { posts: 25, comments: 25 },
    rateLimits: "No plan rate limit; an unpublished per-second safety ceiling returns rate_limited (free).",
    historicalCoverage: "About the newest 1,000 posts per sort; reads public logged-out pages.",
    latency: "Live; cached responses flagged meta.is_cached and free.",
    commercialUse: "Allowed, including storage and redistribution (terms §11).",
    storageRestrictions: "None beyond applicable law (terms §6).",
    knownLimitations: [
      "No subreddit-wide comment feed: comments only per thread.",
      "Cursor expires after 1 h (posts) / 24 h (comments).",
      "Live 2027-01-02: /comments returned 25 per credit (never 200); page 2 of a small thread returned 1 comment for 1 credit.",
      "Live: an exact repeat request was not served from cache and was billed; an empty answer (since in the future) was billed; a 400 was free.",
      "Live: sort=new is not chronological — in a 3-minute megathread window it returned 17 of the 25 comments FetchLayer saw, on a small thread 7 of 49.",
      "search_comments: 10 per credit. query=\"BanBet Created\" found bot confirmations with parent_id; completeness unverified, so it is not wired in.",
    ],
    docs: [
      "https://socialtap.dev/apis/reddit/subreddit-posts/",
      "https://socialtap.dev/apis/reddit/comments/",
      "https://socialtap.dev/pricing/",
      "https://socialtap.dev/terms/",
    ],
  },

  scrapecreators: {
    id: "scrapecreators",
    displayName: "ScrapeCreators",
    paid: true,
    creditFunded: true,
    order: "desc",
    capabilities: {
      ...NONE,
      recentSubredditPosts: true,
      // subreddit/search needs a query: not a subreddit-wide comment feed.
      recentSubredditComments: false,
      subredditWideComments: false,
      postComments: true,
      historicalQueries: false,
      cursorPagination: true,
      postIds: true,
      commentIds: true,
      parentCommentIds: true,
      authorUsernames: true,
      publicationTimestamps: true,
      updatedContent: true,
      deletedContent: false,
      scores: true,
      subredditFilter: true,
      banbetCommandDetection: false,
      botResponseRetrieval: false,
    },
    contracts: {
      // GET /v1/reddit/subreddit?subreddit=&sort=new&after= — read verbatim with an example response.
      subredditPosts: "verified",
      subredditComments: "unverified",
      // GET /v1/reddit/post/comments?url=&sort=&cursor= — fields came from a summary.
      postComments: "partial",
      historicalWindow: "unverified",
    },
    billing: {
      kind: "per_request",
      unitPriceUsd: 47 / 25_000,
      // Not stated in the docs read 2026-12-30: assumed billed (conservative).
      failedRequestsBilled: true,
      emptyResponsesBilled: true,
      freeCredits: 100,
      plans: ["Freelance $47 / 25,000 credits", "Business $497 / 500,000 credits", "Credits do not expire"],
      usageReporting: "credits_charged / credits_remaining in the JSON body.",
    },
    pageSize: { posts: null, comments: null },
    rateLimits: "No rate limits; stay under 500 concurrent requests; ~30 s server timeout.",
    historicalCoverage: "Reddit listing depth only (timeframe filter for top).",
    latency: "Live fetch, no SLA ('endpoints may stop working at any time').",
    commercialUse: "Allowed, including resale (terms §06); unofficial, not affiliated with Reddit.",
    storageRestrictions: "None stated for the customer; the provider may store responses.",
    knownLimitations: ["No subreddit-wide comment feed.", "Page size NOT STATED."],
    docs: [
      "https://docs.scrapecreators.com/v1/reddit/subreddit",
      "https://docs.scrapecreators.com/v1/reddit/post/comments",
      "https://scrapecreators.com/pricing",
      "https://scrapecreators.com/terms",
    ],
  },

  mindcase: {
    id: "mindcase",
    displayName: "Mindcase",
    paid: true,
    order: "desc",
    capabilities: {
      ...NONE,
      recentSubredditPosts: true,
      postComments: true,
      postIds: true,
      commentIds: true,
      publicationTimestamps: true,
      scores: true,
      subredditFilter: true,
    },
    contracts: {
      subredditPosts: "verified",
      subredditComments: "unverified",
      // Every thread-comments call has failed with HTTP 422 since 2026-11-26.
      postComments: "partial",
      historicalWindow: "unverified",
    },
    billing: {
      kind: "per_record",
      unitPriceUsd: 0.005,
      failedRequestsBilled: true,
      emptyResponsesBilled: false,
      freeCredits: 0,
      plans: ["Per returned row (~$0.005)"],
      usageReporting: "mindcase_usage_events (estimated from rows returned).",
    },
    pageSize: { posts: 100, comments: 100 },
    rateLimits: "MINDCASE_MAX_CONCURRENCY; async job API.",
    historicalCoverage: "Newest N of a listing; no time filter.",
    latency: "Async job, seconds to minutes.",
    commercialUse: "Existing contract.",
    storageRestrictions: "Existing contract.",
    knownLimitations: [
      "DISABLED: never selected unless MINDCASE_FALLBACK_ENABLED and MINDCASE_SPENDING_APPROVED are both true AND it is listed in REDDIT_PROVIDER_PRIORITY.",
    ],
    docs: [],
  },
};

/** Which catalog operation a stream needs. */
export function operationFor(stream: "POSTS" | "COMMENTS", threadScoped: boolean): RedditOperation {
  if (stream === "POSTS") return "subredditPosts";
  return threadScoped ? "postComments" : "subredditComments";
}

/** Capabilities a job requires before a provider may serve it. */
export function capabilityRequirementsMet(
  entry: RedditSourceCatalogEntry,
  operation: RedditOperation,
): boolean {
  const c = entry.capabilities;
  switch (operation) {
    case "subredditPosts":
      return c.recentSubredditPosts && c.postIds && c.publicationTimestamps && c.subredditFilter;
    case "subredditComments":
      // Thread membership (post id) is required; the parent COMMENT id is not —
      // a reply stored without it still counts, it just is not threaded.
      return c.subredditWideComments && c.commentIds && c.postIds && c.publicationTimestamps;
    case "postComments":
      return c.postComments && c.commentIds && c.publicationTimestamps;
    case "historicalWindow":
      return c.historicalQueries && c.timestampPagination;
  }
}

/**
 * Eligible on paper: the capability exists AND its contract has been read.
 * `unverified` is never enough, whatever the configuration says.
 */
export function isOperationEligible(id: RedditSourceId, operation: RedditOperation): boolean {
  const entry = REDDIT_SOURCE_CATALOG[id];
  return entry.contracts[operation] !== "unverified" && capabilityRequirementsMet(entry, operation);
}

/** Estimated USD for `units` billable units (pages/requests/credits). Free → 0. */
export function estimateUnitsCostUsd(id: RedditSourceId, units: number, unitPriceOverride?: number): number {
  const billing = REDDIT_SOURCE_CATALOG[id].billing;
  if (billing.kind === "free") return 0;
  const price = unitPriceOverride ?? billing.unitPriceUsd;
  return Math.max(0, units) * price;
}
