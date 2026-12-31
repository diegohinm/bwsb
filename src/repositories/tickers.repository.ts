import { Prisma } from "@prisma/client";
import { ACTIVE_REDDIT_COMMUNITIES, communitySnapshotKey } from "../config/redditCommunities.js";
import { prisma } from "../lib/prisma.js";
import { toDbRow, toDbRows } from "../lib/rows.js";
import type { Ticker } from "../types/domain.js";
import {
  analyticsEligibleProvenances,
  stampPermitsAnalytics,
  type AnalyticsExclusion,
} from "../services/social/redditContentPresentation.service.js";

/** Columns the ticker endpoints expose. */
const TICKER_COLUMNS = {
  ticker: true,
  companyName: true,
  exchange: true,
  isActive: true,
  isCommonWord: true,
  createdAt: true,
} as const;

/**
 * A symbol's name as its listing directory publishes it, verbatim — e.g.
 * "NVIDIA Corporation - Common Stock". Display shaping happens in the service.
 */
export interface ListingName {
  symbol: string;
  listingName: string;
  /** The directory that supplied the row, e.g. NASDAQ_TRADER_NASDAQ_LISTED. */
  source: string;
}

/**
 * Data access for tickers and their derived daily/narrative context.
 *
 * Rows are returned with their database column names (see lib/rows.ts) because
 * the ticker/search routes serialize them straight onto the wire.
 */
export const tickersRepository = {
  /**
   * Listing-directory names for a set of symbols, in one query.
   *
   * Only rows an importer supplied (`source` set — see jobs/refreshTickerCatalog)
   * are returned. A row no directory owns is development seed data, and its
   * name is not something the product can cite as fact; a symbol without a
   * directory row simply has no name here, and the caller says so.
   */
  async listingNames(symbols: readonly string[]): Promise<ListingName[]> {
    const wanted = [...new Set(symbols.map((s) => s.toUpperCase()))];
    if (wanted.length === 0) return [];

    const rows = await prisma.tickers.findMany({
      where: { ticker: { in: wanted }, source: { not: null } },
      select: { ticker: true, companyName: true, source: true },
    });

    return rows.flatMap((r) => {
      const name = r.companyName?.trim();
      return name && r.source
        ? [{ symbol: r.ticker.toUpperCase(), listingName: name, source: r.source }]
        : [];
    });
  },

  async listAll(q?: string): Promise<Ticker[]> {
    const rows = await prisma.tickers.findMany({
      select: TICKER_COLUMNS,
      ...(q
        ? {
            where: {
              OR: [
                { ticker: { contains: q, mode: "insensitive" as const } },
                { companyName: { contains: q, mode: "insensitive" as const } },
              ],
            },
          }
        : {}),
      orderBy: { ticker: "asc" },
    });
    return toDbRows<Ticker>("Tickers", rows);
  },

  /**
   * The catalog ordered by how much Reddit is actually talking about each
   * symbol, using the newest `trending_ticker_snapshots` batch the worker wrote.
   *
   * Two rules keep this honest:
   *   - a symbol with no measurement gets `mention_count: null`, not 0, and
   *     sorts after every measured one — the list never implies a rank we did
   *     not measure;
   *   - when no snapshot exists at all, this degrades to the alphabetical
   *     catalog with `mention_count` null everywhere, which is exactly the old
   *     behaviour plus an empty column.
   *
   * Reads stored rows only; it cannot trigger a provider call.
   */
  async listPopular(
    q?: string,
    timeframe = "24h",
  ): Promise<{ rows: Ticker[]; snapshotAt: string | null }> {
    const [catalog, newest] = await Promise.all([
      this.listAll(q),
      prisma.trendingTickerSnapshots.aggregate({
        where: { timeframe: communitySnapshotKey(timeframe) },
        _max: { snapshotAt: true },
      }),
    ]);

    const snapshotAt = newest._max.snapshotAt;
    if (!snapshotAt) {
      return {
        rows: catalog.map((t) => ({ ...t, mention_count: null })),
        snapshotAt: null,
      };
    }

    const trending = await prisma.trendingTickerSnapshots.findMany({
      where: { timeframe: communitySnapshotKey(timeframe), snapshotAt },
      select: { symbol: true, mentionCount: true, providerSocial: true },
    });
    // Only rows counted from providers permitted analytics now (stampPermitsAnalytics).
    const mentions = new Map(
      trending
        .filter((r) => stampPermitsAnalytics(r.providerSocial))
        .map((r) => [r.symbol.toUpperCase(), r.mentionCount ?? 0]),
    );

    const rows = catalog
      .map((t) => ({ ...t, mention_count: mentions.get(t.ticker.toUpperCase()) ?? null }))
      .sort((a, b) => {
        const am = a.mention_count;
        const bm = b.mention_count;
        if (am === null && bm === null) return a.ticker.localeCompare(b.ticker);
        if (am === null) return 1;
        if (bm === null) return -1;
        return bm - am || a.ticker.localeCompare(b.ticker);
      });

    return { rows, snapshotAt: snapshotAt.toISOString() };
  },

  async findByTicker(ticker: string): Promise<Ticker | null> {
    const row = await prisma.tickers.findUnique({
      where: { ticker },
      select: TICKER_COLUMNS,
    });
    return row ? toDbRow<Ticker>("Tickers", row) : null;
  },

  /** Substring match on symbol or company, with symbol prefix matches first. */
  async search(term: string, limit = 20): Promise<Ticker[]> {
    const rows = await prisma.tickers.findMany({
      where: {
        OR: [
          { ticker: { contains: term, mode: "insensitive" } },
          { companyName: { contains: term, mode: "insensitive" } },
        ],
      },
      select: TICKER_COLUMNS,
      orderBy: { ticker: "asc" },
    });

    const prefix = term.toLowerCase();
    return toDbRows<Ticker>(
      "Tickers",
      // `ORDER BY (ticker ILIKE 'term%') DESC, ticker ASC` — a boolean sort key
      // Prisma cannot express, applied here over the already symbol-sorted rows.
      [...rows]
        .sort(
          (a, b) =>
            Number(b.ticker.toLowerCase().startsWith(prefix)) -
            Number(a.ticker.toLowerCase().startsWith(prefix)),
        )
        .slice(0, limit),
    );
  },

  /**
   * Global ticker/company search for the header search bar.
   * Ranking: exact ticker → ticker starts-with → company contains → ticker asc.
   */
  async searchTickers(term: string, limit = 8): Promise<Ticker[]> {
    const rows = await prisma.tickers.findMany({
      where: {
        OR: [
          { ticker: { startsWith: term, mode: "insensitive" } },
          { companyName: { contains: term, mode: "insensitive" } },
        ],
      },
      select: {
        ticker: true,
        companyName: true,
        exchange: true,
        isActive: true,
        isCommonWord: true,
      },
      orderBy: { ticker: "asc" },
    });

    const needle = term.toLowerCase();
    const priority = (t: { ticker: string; companyName: string | null }): number => {
      if (t.ticker.toLowerCase() === needle) return 0;
      if (t.ticker.toLowerCase().startsWith(needle)) return 1;
      if (t.companyName?.toLowerCase().includes(needle)) return 2;
      return 3;
    };

    // The CASE ranking, applied over rows already sorted by symbol so ties keep
    // their alphabetical order.
    return toDbRows<Ticker>(
      "Tickers",
      [...rows].sort((a, b) => priority(a) - priority(b)).slice(0, limit),
    );
  },

  /**
   * Daily (UTC) metrics, oldest first.
   *
   * `window` is either a number of trailing whole UTC days (the historical
   * series), or an exact `{ since, until }` window: then ONLY items posted
   * inside it are counted, so a bucket for a day the window merely touches holds
   * just the window's part of that day — never the rest of it. That is what the
   * ticker overview uses, so a 24h request cannot return two weeks of history.
   */
  async dailyMetrics(ticker: string, window: number | { since: Date; until: Date } = 14) {
    let since: Date;
    let until: Date;
    if (typeof window === "number") {
      since = new Date();
      since.setUTCHours(0, 0, 0, 0);
      since.setUTCDate(since.getUTCDate() - window);
      until = new Date();
    } else {
      ({ since, until } = window);
    }

    // Legacy daily rollups have no community attribution. Count active items
    // directly so a mixed historical day cannot enter the General chart. Only
    // records whose provider is permitted analytics are counted.
    const scope = Prisma.join([...ACTIVE_REDDIT_COMMUNITIES]);
    const eligible = analyticsEligibleProvenances();
    return prisma.$queryRaw(Prisma.sql`
      WITH items AS (
        SELECT posted_at, author_hash, stance, tickers FROM social_posts
        WHERE posted_at >= ${since} AND posted_at <= ${until}
          AND subreddit IN (${scope}) AND cardinality(tickers) > 0
          AND provider = ANY(${eligible}::text[])
        UNION ALL
        SELECT posted_at, author_hash, stance, tickers FROM social_comments
        WHERE posted_at >= ${since} AND posted_at <= ${until}
          AND subreddit IN (${scope}) AND cardinality(tickers) > 0
          AND provider = ANY(${eligible}::text[])
      ), daily AS (
        SELECT (posted_at AT TIME ZONE 'UTC')::date AS day,
               count(*) FILTER (WHERE matched)::int AS mentions,
               count(DISTINCT author_hash) FILTER (WHERE matched)::int AS unique_authors,
               count(*) FILTER (WHERE matched AND stance = 'bullish')::int AS bullish,
               count(*) FILTER (WHERE matched AND stance = 'bearish')::int AS bearish,
               count(*) FILTER (WHERE matched AND stance = 'neutral')::int AS neutral,
               sum(cardinality(tickers)) AS total
        FROM (SELECT *, ${ticker} = ANY(tickers) AS matched FROM items) scoped
        GROUP BY 1
      )
      SELECT ${ticker}::text AS ticker, day, mentions, unique_authors, bullish, bearish, neutral,
             (bullish - bearish)::float / mentions AS sentiment_score,
             mentions::float / total AS mention_share
      FROM daily WHERE mentions > 0 ORDER BY day
    `);
  },

  /**
   * Records mentioning `ticker` inside the window that are NOT counted by
   * dailyMetrics: provider missing or not permitted analytics.
   */
  async excludedMentions(ticker: string, window: { since: Date; until: Date }): Promise<AnalyticsExclusion> {
    const scope = Prisma.join([...ACTIVE_REDDIT_COMMUNITIES]);
    const eligible = analyticsEligibleProvenances();
    const rows = await prisma.$queryRaw<{ provider: string; n: bigint }[]>(Prisma.sql`
      SELECT coalesce(provider, '<none>') AS provider, count(*)::bigint AS n FROM (
        SELECT provider FROM social_posts
         WHERE posted_at >= ${window.since} AND posted_at <= ${window.until}
           AND subreddit IN (${scope}) AND ${ticker} = ANY(tickers)
           AND (provider IS NULL OR NOT (provider = ANY(${eligible}::text[])))
        UNION ALL
        SELECT provider FROM social_comments
         WHERE posted_at >= ${window.since} AND posted_at <= ${window.until}
           AND subreddit IN (${scope}) AND ${ticker} = ANY(tickers)
           AND (provider IS NULL OR NOT (provider = ANY(${eligible}::text[])))
      ) x GROUP BY 1`);
    return {
      items: rows.reduce((sum, r) => sum + Number(r.n), 0),
      provenances: rows.map((r) => r.provider).sort(),
    };
  },

  async narratives(ticker: string) {
    const rows = await prisma.narrativeEvents.findMany({
      where: { ticker },
      select: {
        id: true,
        ticker: true,
        narrative: true,
        narrativeType: true,
        strength: true,
        firstSeenAt: true,
        lastSeenAt: true,
        metadata: true,
      },
      orderBy: { strength: "desc" },
    });
    return toDbRows("NarrativeEvents", rows);
  },

  async ddQuality(ticker: string) {
    const rows = await prisma.ddQualityScores.findMany({
      where: { ticker },
      select: {
        id: true,
        redditPostId: true,
        ticker: true,
        score: true,
        category: true,
        explanation: true,
        evidenceScore: true,
        sourceScore: true,
        calculationScore: true,
        catalystScore: true,
        riskDisclosureScore: true,
        originalityScore: true,
        createdAt: true,
      },
      orderBy: { score: "desc" },
    });
    return toDbRows("DdQualityScores", rows);
  },
};
