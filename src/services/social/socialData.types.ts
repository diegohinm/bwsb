/**
 * Shared contract for Reddit-like social data.
 *
 * The app NEVER scrapes Reddit. Every implementation of `SocialDataProvider` is
 * either local fixture/mock data or a third-party aggregator queried from the
 * backend only (API keys stay server-side). Providers are interchangeable — a
 * page must never assume a specific one, and the response always echoes which
 * provider/source produced it so the UI can badge demo vs. live data.
 */

export const PULSE_TIMEFRAMES = ["1h", "6h", "24h", "7d"] as const;
export type PulseTimeframe = (typeof PULSE_TIMEFRAMES)[number];

/** How much history each timeframe covers, in milliseconds. */
export const PULSE_TIMEFRAME_MS: Record<PulseTimeframe, number> = {
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
};

export function isPulseTimeframe(value: unknown): value is PulseTimeframe {
  return (
    typeof value === "string" &&
    (PULSE_TIMEFRAMES as readonly string[]).includes(value)
  );
}

export type SocialDataProviderName =
  | "mock"
  | "mindcase"
  /**
   * The free public Reddit archive, and the PRIMARY ingestion source.
   *
   * It is named here rather than only in the provider layer because ingested
   * rows carry their origin into `social_posts.provider` / `social_comments
   * .provider`, and a row whose provider cannot be named is a row whose cost
   * cannot be attributed. The database column is a plain nullable string, so
   * widening this union needs no migration.
   */
  | "arctic_shift"
  /** Failover Reddit upstreams (services/reddit/sources). Rows keep their origin. */
  | "pullpush"
  | "fetchlayer"
  | "socialtap"
  | "scrapecreators"
  | "brandwatch"
  | "reddit_official";

export type SocialContentType =
  | "post"
  | "comment"
  | "screenshot"
  | "link"
  | "unknown";

export type SocialSentiment = "positive" | "neutral" | "negative";

export type SocialStance = "bullish" | "bearish" | "neutral";

/** Sort orders for the ticker social feed. */
export type SocialFeedSort =
  | "newest"
  | "top"
  | "most_comments"
  | "highest_confidence";

export interface SocialProviderStatus {
  provider: SocialDataProviderName;
  /**
   *  ready        → configured provider is serving live data
   *  mock         → the mock provider is intentionally selected
   *  misconfigured→ a real provider is selected but missing credentials
   *  error        → the provider errored and mock is being served as fallback
   *  degraded     → configured, but the worker's own runs show ingestion failing
   *                 or storing nothing (only on /api/ingestion/status, which has
   *                 that evidence; `configurationStatus` keeps "ready")
   */
  status: "ready" | "mock" | "misconfigured" | "error" | "degraded";
  /** The configuration-only verdict, when `status` also weighs ingestion evidence. */
  configurationStatus?: "ready" | "mock" | "misconfigured" | "error";
  source: string;
  networkAccess: boolean;
  message?: string;
  updatedAt: string;
}

export interface SocialPostItem {
  id: string;
  provider: SocialDataProviderName;
  source: string;
  subreddit: string;
  type: SocialContentType;
  title?: string;
  text?: string;
  url?: string;
  /** Anonymized author reference — never a raw Reddit username. */
  authorHash?: string;
  score?: number;
  numComments?: number;
  createdAt: string;
  tickers: string[];
  sentiment: SocialSentiment;
  stance: SocialStance;
  confidence: number;
  isScreenshot: boolean;
  /**
   * For a COMMENT, the Reddit id of the thread it belongs to.
   *
   * Carried on the item rather than resolved later because a comments job is
   * scoped to one thread and therefore KNOWS the parent, while the individual
   * records frequently omit it. Without this the comment cannot inherit the
   * thread's Daily/Tomorrow/Weekend classification, and the Daily Discussion
   * filter — which reads that inherited value rather than joining — would see
   * nothing. Undefined on posts.
   */
  postExternalId?: string;
  /**
   * The subreddit's own label for the post, when the source returns one.
   *
   * Carried through because it is the most reliable way to recognize a daily
   * discussion thread: it is the community's classification rather than an
   * inference from the title. Optional — the current provider does not supply
   * it for every item, so the title patterns remain the fallback.
   */
  flair?: string;
  /**
   * For a COMMENT, the bare Reddit id of the comment it REPLIES to.
   *
   * Undefined on a post, and undefined on a TOP-LEVEL comment — Reddit's
   * `parent_id` is `t3_…` there, meaning the parent is the thread itself, which
   * `postExternalId` already records. Only a `t1_…` parent is a real comment.
   *
   * Carried so the Discussion feed can show what a reply is answering. Without
   * it a comment reading "exactly, and the guidance proves it" is unreadable
   * without leaving the app, which is the entire problem the comments view has.
   */
  parentCommentId?: string;
  /** Reddit's own fullname (`t3_1vi969l`), used to build comment permalinks. */
  redditId?: string;
  /** A link the post points OUT to. Never the thread's own permalink. */
  externalLink?: string;
}

export type SentimentSplit = {
  bullish: number;
  neutral: number;
  bearish: number;
};

export interface SubredditPulseMetric {
  /** Display form, e.g. `r/wallstreetbets`. */
  subreddit: string;
  activityScore: number;
  mentions: number;
  /** Null when the community has no items in the window — nothing to compare. */
  changePct: number | null;
  /**
   * Mood / sentiment / stance / split are MEASUREMENTS of the items in the
   * window. A community with zero items has none of them: they are null, never
   * a default "Neutral" that would read as a reading of a quiet crowd.
   */
  mood: string | null;
  topTickers: string[];
  sentiment: SocialSentiment | null;
  stance: SocialStance | null;
  /** Bullish/neutral/bearish share (0-100) used by the segment meters. */
  sentimentSplit: SentimentSplit | null;
  /** One-line human explanation of the mood (or of the missing sample). */
  explanation: string;
  recentPosts: SocialPostItem[];
  recentComments: SocialPostItem[];
}

export interface EmergingTickerMetric {
  ticker: string;
  firstDetectedSubreddit: string;
  spreadCount: number;
  accelerationScore: number;
  status: "early" | "heating" | "crowded";
}

export interface CommunityDivergenceMetric {
  ticker: string;
  summary: string;
  communities: {
    subreddit: string;
    stance: SocialStance;
    sentiment: SocialSentiment;
  }[];
}

/**
 * A single ticker ranked by how much Reddit is talking about it, with the
 * dominant crowd stance. Aggregated across every tracked community, so it is the
 * canonical "top mentioned across Reddit investing communities" list that feeds
 * the dashboard ticker strip. Provider-agnostic — computed from the same
 * normalized items every provider produces.
 */
export interface TopMentionedTicker {
  symbol: string;
  mentionCount: number;
  stance: SocialStance;
}

export interface PulseHeatmap {
  tickers: string[];
  subreddits: string[];
  /** rows = tickers, cols = subreddits, value 0..100 = mention intensity. */
  cells: number[][];
}

export interface SubredditPulseResponse {
  timeframe: PulseTimeframe;
  provider: SocialDataProviderName;
  source: string;
  isMock: boolean;
  updatedAt: string;
  warning?: string;
  /**
   * `status: "insufficient"` — the selected window holds NO items, so there is
   * no score, label, description or change to report: all four are null. A
   * zero-item window used to come back as score 50 "Cautious Retail", which is
   * the formula's neutral midpoint, not a measurement.
   */
  overall: {
    status: "ok" | "insufficient";
    /** Items (posts + comments) the score was computed from. */
    sampleSize: number;
    score: number | null;
    label: string | null;
    description: string | null;
    changePct: number | null;
  };
  subreddits: SubredditPulseMetric[];
  emergingTickers: EmergingTickerMetric[];
  divergence: CommunityDivergenceMetric[];
  heatmap: PulseHeatmap;
  /** Top tickers by raw mention volume across the selected communities (desc). */
  topMentioned: TopMentionedTicker[];
  /**
   * Every community the platform tracks (canonical names, no `r/`). The client
   * renders its filter chips from this, so adding a community stays a
   * backend-only change.
   */
  availableSubreddits: string[];
  /**
   * The communities THIS response was calculated from — echoes the request
   * filter after normalization/validation, so the client can tell which of its
   * requested names survived.
   */
  selectedSubreddits: string[];
}

export interface TickerSocialFeedResponse {
  ticker: string;
  provider: SocialDataProviderName;
  source: string;
  isMock: boolean;
  updatedAt: string;
  warning?: string;
  items: SocialPostItem[];
}

/**
 * A stored item as the PUBLIC may see it — the only social item shape any
 * public response carries (services/social/redditContentPresentation.service.ts
 * builds it). Allowlisted field by field: there is no `text`, no external link,
 * no provider-internal id. `body` exists only under an authorized FULL mode.
 */
export interface PublicSocialItem {
  id: string;
  /** Source attribution: which provider the stored copy came from. */
  provider: SocialDataProviderName;
  source: string;
  subreddit: string;
  type: SocialContentType;
  displayMode: "metadata_only" | "preview" | "full";
  /** Post title as the policy allows; null for comments and in METADATA_ONLY. */
  title: string | null;
  /** Bounded excerpt; null when not permitted, removed, or too short to excerpt. */
  preview: string | null;
  isTruncated: boolean;
  previewOmitted: "empty" | "deleted" | "short_content" | null;
  body?: string;
  /** The original on Reddit, validated; null when none was stored. */
  url: string | null;
  /** Pseudonymous; null for removed content. */
  authorHash: string | null;
  score?: number;
  numComments?: number;
  createdAt: string;
  /** Derived; empty when analytics are not permitted for the provenance. */
  tickers: string[];
  sentiment: SocialSentiment | null;
  stance: SocialStance | null;
  confidence: number | null;
  isScreenshot: boolean;
  flair?: string;
}

export type PublicSubredditPulseMetric = Omit<SubredditPulseMetric, "recentPosts" | "recentComments"> & {
  recentPosts: PublicSocialItem[];
  recentComments: PublicSocialItem[];
};

export type PublicSubredditPulseResponse = Omit<SubredditPulseResponse, "subreddits"> & {
  subreddits: PublicSubredditPulseMetric[];
};

export type PublicTickerSocialFeedResponse = Omit<TickerSocialFeedResponse, "items"> & {
  items: PublicSocialItem[];
};
