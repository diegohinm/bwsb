import { stripStaleAfterSeconds } from "../services/dashboard/tickerStrip.service.js";
import { prisma } from "../lib/prisma.js";
import { DEFAULT_ACTIVE_COMMUNITY } from "../config/redditCommunities.js";
import { readCoverage, tapeConfig, type TapeWindow } from "../services/dashboard/tapeMomentum.js";
import { WORKER_PULSE_TIMEFRAMES } from "../config/ingestion.js";
import { ACTIVE_REDDIT_COMMUNITIES, isActiveCommunity } from "../config/redditCommunities.js";
import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
import {
  readLatestQuotes,
  type StoredQuote,
} from "../repositories/marketSnapshots.repository.js";
import {
  readSocialItems,
  saveTrendingTickers,
  type TrendingTickerInput,
} from "../repositories/socialSnapshots.repository.js";
import { buildTopMentioned, buildSubredditPulse } from "../services/social/pulseAggregator.service.js";
import {
  analyticsAllowedFor,
  analyticsEligibleProvenances,
  analyticsProcessingEnabled,
  analyticsProcessingSkipped,
} from "../services/social/redditContentPresentation.service.js";
import {
  PULSE_TIMEFRAME_MS,
  type PulseTimeframe,
  type SocialPostItem,
  type SocialStance,
  type TopMentionedTicker,
} from "../services/social/socialData.types.js";

/**
 * WORKER JOB — trending ticker strip.
 *
 * Produces the ranking behind the Dashboard's moving tape, from what Reddit is
 * ACTUALLY talking about:
 *
 *   1. read recent social_posts/social_comments for the timeframe window
 *   2. drop anything from the mock social provider — demo content must never
 *      be counted as a mention — and anything whose provider is not permitted
 *      analytics (content policy): those records are excluded, not counted
 *   3. rank symbols by mention volume (same aggregator the Pulse page uses),
 *      over each item's `tickers` — the display projection of the sanitized
 *      ticker associations written at ingestion
 *   4. record the latest REAL worker-stored quote alongside, for history
 *   5. store the ranked list in trending_ticker_snapshots
 *
 * Both inputs are DATABASE reads — this job calls no provider, so it works even
 * while upstreams are rate-limited or down; it simply reflects the last
 * ingested data. Symbols are never hardcoded: SPY/QQQ appear only if retail is
 * genuinely mentioning them.
 *
 * The API re-joins quotes at read time (services/dashboard/tickerStrip.service),
 * so the price stored here is a record of what was known when the ranking was
 * made, not what the strip shows.
 */

const MAX_TICKERS_PER_TIMEFRAME = 30;

/** Sentiment label implied by a crowd stance. */
function sentimentOf(stance: SocialStance) {
  return stance === "bullish" ? "positive" : stance === "bearish" ? "negative" : "neutral";
}

/**
 * Content that may be counted: a real Reddit source (the mock provider's items
 * are excluded) whose provider is permitted analytics, in an active community.
 */
export function realSocialItems(items: SocialPostItem[]): SocialPostItem[] {
  return items.filter(
    (it) => it.provider !== "mock" && analyticsAllowedFor(it.provider) && isActiveCommunity(it.subreddit),
  );
}

/** Every real provider that contributed content, stable and human-readable. */
function socialProviderLabel(items: SocialPostItem[]): string {
  return [...new Set(items.map((it) => it.provider))].sort().join("+");
}

export interface TrendingRanking {
  /** The real items the ranking was counted over. */
  real: SocialPostItem[];
  top: TopMentionedTicker[];
}

/** Rank symbols by mentions in REAL content only. Pure — exported for tests. */
export function rankTrending(items: SocialPostItem[], timeframe: PulseTimeframe): TrendingRanking {
  const real = realSocialItems(items);
  if (real.length === 0) return { real, top: [] };
  const top = buildSubredditPulse(real, timeframe, ACTIVE_REDDIT_COMMUNITIES).topMentioned.slice(0, MAX_TICKERS_PER_TIMEFRAME);
  return { real, top };
}

/**
 * Strip rows for one timeframe. Pure — exported for tests.
 *
 * `isMock` is false by construction: mock content is filtered out before
 * counting and mock quotes are never attached. A symbol without a real quote
 * is NOT demo data — its mentions are real and its price is simply unknown,
 * which is what `price: null` / `providerMarket: "none"` record.
 */
export function buildTrendingRows(
  ranking: TrendingRanking | { providers: string; top: TopMentionedTicker[] },
  quotes: StoredQuote[],
  timeframe: PulseTimeframe,
): TrendingTickerInput[] {
  const { top } = ranking;
  const providerSocial = "providers" in ranking ? ranking.providers : socialProviderLabel(ranking.real);
  if (!providerSocial || top.length === 0) return [];

  const realQuotes = new Map(
    quotes
      .filter((q) => !q.isMock && q.provider !== "mock" && q.price != null)
      .map((q) => [q.symbol.toUpperCase(), q]),
  );


  return top.map((t) => {
    const q = realQuotes.get(t.symbol.toUpperCase());
    return {
      timeframe,
      symbol: t.symbol,
      mentionCount: t.mentionCount,
      sentiment: sentimentOf(t.stance),
      stance: t.stance,
      price: q?.price ?? null,
      changePct: q?.changePct ?? null,
      providerSocial,
      providerMarket: q ? String(q.provider) : "none",
      isMock: false,
    };
  });
}

type Mention = { postedAt: Date | null; tickers: string[]; stance: string | null; confidence: unknown };

export function rankWindows(rows: Mention[], end: number, complete: boolean) {
  const period = tapeConfig.period;
  const items = rows.filter(r => r.postedAt && +r.postedAt > end - 2 * period && +r.postedAt <= end)
    .map(r => ({ at: +r.postedAt!, tickers: r.tickers,
      confidence: Number(r.confidence ?? 0.5), stance: (r.stance ?? "neutral") as SocialStance }));
  const top = buildTopMentioned(items.filter(r => r.at > end - period), MAX_TICKERS_PER_TIMEFRAME);
  if (!complete) return { top, previous: null };
  // No rank cutoff in the preceding window, including symbols outside its top 20.
  const history = buildTopMentioned(items.filter(r => r.at <= end - period), Infinity);
  const counts = new Map(history.map(t => [t.symbol, t.mentionCount]));
  return { top, previous: Object.fromEntries(top.map(t => [t.symbol, counts.get(t.symbol) ?? 0])) };
}

async function rollingRanking(now: number) {
  const { end, complete } = await readCoverage(now);
  const fresh = end > 0 && now - end <= stripStaleAfterSeconds() * 1000;
  const reference = fresh ? end : now;
  const span = { postedAt: { gt: new Date(reference - 2 * tapeConfig.period), lte: new Date(reference) },
    subreddit: DEFAULT_ACTIVE_COMMUNITY, tickers: { isEmpty: false } };
  const eligible = analyticsEligibleProvenances().filter((p) => p !== "mock");
  const query = {
    where: { ...span, provider: { in: eligible } },
    select: { postedAt: true, tickers: true, confidence: true, stance: true, provider: true },
  };
  // Ticker-bearing records in the same two periods that are NOT counted
  // (provider missing or not permitted analytics; mock is demo, not coverage).
  const notCounted = { ...span, OR: [{ provider: null }, { provider: { notIn: [...eligible, "mock"] } }] };
  const [posts, comments, excludedPosts, excludedComments] = await Promise.all([
    prisma.socialPosts.findMany(query), prisma.socialComments.findMany(query),
    prisma.socialPosts.count({ where: notCounted }), prisma.socialComments.count({ where: notCounted }),
  ]);
  const items = [...posts, ...comments];
  const excludedItems = excludedPosts + excludedComments;
  // GROWTH NEEDS COMPARABLE COVERAGE. With records excluded from either
  // period, the two periods no longer describe the same share of what was
  // stored, so no previous count is published and no growth is computed.
  const { top, previous } = rankWindows(items, reference, fresh && complete && excludedItems === 0);
  const tape: TapeWindow = { asOf: fresh ? new Date(end).toISOString() : null, previous, empty: !top.length };
  const providers = [...new Set(items.filter(r => +r.postedAt! > reference - tapeConfig.period)
    .map(r => r.provider))].sort().join("+");
  return { top, tape, providers, excludedItems };
}

export async function refreshTickerStrip(): Promise<JobMetadata> {
  if (!analyticsProcessingEnabled()) return analyticsProcessingSkipped();
  const snapshotAt = new Date().toISOString();
  const perTimeframe: Record<string, number> = {};
  /** Items read and not counted: mock, or provider not permitted analytics. */
  const mockItemsExcluded: Record<string, number> = {};
  let totalRows = 0;
  let tape: TapeWindow | undefined;

  for (const timeframe of WORKER_PULSE_TIMEFRAMES as readonly PulseTimeframe[]) {
    if (timeframe === "24h" && isActiveCommunity(DEFAULT_ACTIVE_COMMUNITY)) {
      const result = await rollingRanking(Date.parse(snapshotAt));
      tape = result.tape;
      mockItemsExcluded[timeframe] = result.excludedItems;
      const quotes = await readLatestQuotes(result.top.map(t => t.symbol));
      const rows = buildTrendingRows(result, quotes, timeframe);
      perTimeframe[timeframe] = await saveTrendingTickers(rows, snapshotAt);
      totalRows += rows.length;
      continue;
    }
    const sinceIso = new Date(Date.now() - PULSE_TIMEFRAME_MS[timeframe]).toISOString();
    const items = await readSocialItems({ sinceIso, limit: 2_000 });
    const ranking = rankTrending(items, timeframe);
    mockItemsExcluded[timeframe] = items.length - ranking.real.length;
    if (ranking.top.length === 0) {
      perTimeframe[timeframe] = 0;
      continue;
    }

    // Quotes for the ranked symbols only. A symbol without one still ships —
    // mentions are the point, the price is a bonus.
    const quotes = await readLatestQuotes(ranking.top.map((t) => t.symbol));
    const rows = buildTrendingRows(ranking, quotes, timeframe);
    if (rows.length === 0) {
      perTimeframe[timeframe] = 0;
      continue;
    }

    perTimeframe[timeframe] = await saveTrendingTickers(rows, snapshotAt);
    totalRows += rows.length;
  }

  if (totalRows === 0 && !tape?.asOf) {
    throw new Error(
      "No real social items in any timeframe window — previous strip snapshots kept.",
    );
  }

  return { snapshotAt, tape, rowsPerTimeframe: perTimeframe, mockItemsExcluded, totalRows };
}

// Manual run: npm run strip:refresh
if (isMainModule(import.meta.url)) {
  void runJobAsScript("refreshTickerStrip", refreshTickerStrip);
}
