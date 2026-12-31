import type { Prisma } from "@prisma/client";

import { prisma } from "../lib/prisma.js";
import { num } from "../lib/numeric.js";
import { hashAuthor } from "./redditContent.repository.js";
import { toAuthorHandle } from "../realtime/discussionEvents.js";
import {
  analyticsEligibleProvenances,
  provenancesPermitting,
  safeRedditLink,
  usernamesAllowedFor,
} from "../services/social/redditContentPresentation.service.js";
import type {
  BanbetOperator,
  BanbetSide,
  BanbetStatus,
  WsbBanbet,
} from "../services/wsb/wsb.types.js";

/**
 * Banbet storage.
 *
 *   WORKER writes: upsertBanbets, expireDueBanbets
 *   API reads:     readResolvedBanbets, readExpiringBanbets, readBanbetsForUser
 *
 * A banbet is a LIVE record, not a snapshot: it is created open and later moves
 * to won/lost/expired, so `external_id` keys an upsert instead of appending a
 * new row per run. Re-ingesting the same window is therefore idempotent.
 *
 * Identity is stored hashed. `display_username` is written only when the source
 * permits showing the handle, and the read layer falls back to an anonymous
 * label rather than leaking the hash.
 */

export interface BanbetInput {
  externalId: string;
  usernameHash: string;
  displayUsername: string | null;
  appUserId?: string | null;
  ticker: string;
  operator: BanbetOperator;
  targetPrice: number;
  side: BanbetSide;
  status: BanbetStatus;
  resultPct: number | null;
  sourceUrl: string | null;
  subreddit: string | null;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  provider: string;
  source: string;
  isMock: boolean;
}

// ── Worker writes ────────────────────────────────────────────────────────────

/**
 * Upsert a batch of banbets. Written one at a time and not wrapped in a
 * transaction: a single malformed record must not discard a whole run.
 */
export async function upsertBanbets(rows: BanbetInput[]): Promise<number> {
  let written = 0;
  for (const r of rows) {
    await prisma.wsbBanbets.upsert({
      where: { externalId: r.externalId },
      create: {
        externalId: r.externalId,
        usernameHash: r.usernameHash,
        displayUsername: r.displayUsername,
        appUserId: r.appUserId ?? null,
        ticker: r.ticker,
        operator: r.operator,
        targetPrice: r.targetPrice,
        side: r.side,
        status: r.status,
        resultPct: r.resultPct,
        sourceUrl: r.sourceUrl,
        subreddit: r.subreddit,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        resolvedAt: r.resolvedAt,
        provider: r.provider,
        source: r.source,
        isMock: r.isMock,
      },
      // NOTHING ABOUT THE OUTCOME MOVES HERE, and that is the point.
      //
      // The terms of a bet (ticker, target, operator, side, creation) are fixed
      // the moment it is placed, so rewriting them from a later fetch would
      // silently rewrite history. The LIFECYCLE is excluded for a sharper
      // reason: every caller of this function re-ingests the same window and
      // passes `status: "open", resultPct: null, resolvedAt: null`, because that
      // is all a freshly-extracted call can say. Writing those three on update
      // therefore reset every already-resolved bet back to open on the next run,
      // and the resolver settled it again from whatever the price was by then.
      //
      // Resolution is written by the code that actually decides it — the
      // resolve phase for candidates, the bot ingestion for records — never by
      // re-ingestion.
      update: {
        displayUsername: r.displayUsername,
        fetchedAt: new Date(),
      },
    });
    written += 1;
  }
  return written;
}

/**
 * Move past-deadline open CANDIDATES to `expired`.
 *
 * This is a clock transition, not a price judgement: an unresolved candidate
 * whose deadline passed is expired, never "lost". Deciding won/lost requires
 * the price at expiry, which is the resolver's job, not this one's.
 *
 * CONFIRMED RECORDS ARE EXCLUDED, and leaving them open is deliberate.
 *
 * A confirmed banbet's outcome belongs to r/wallstreetbets' bot, which
 * publishes "BanBet Won", "BanBet Lost" and "BanBet Expired" itself. Expiring
 * one here on our own clock did real damage: this ran every WSB_REFRESH_SECONDS
 * with no `confirmation` filter, so a record was flipped to `expired` minutes
 * after its deadline — and because the outcome matcher only considers OPEN
 * bets, the bot's authoritative verdict arriving later could then never be
 * attached to it. A guess overwrote the record and locked the record out.
 *
 * So a confirmed bet past its deadline stays `open`, meaning "awaiting the
 * authoritative outcome", which is the truth. `countAwaitingOutcome` reports
 * how many are in that state so it is visible rather than silent.
 */
export async function expireDueBanbets(now: Date = new Date()): Promise<number> {
  const res = await prisma.wsbBanbets.updateMany({
    where: { status: "open", expiresAt: { lt: now }, confirmation: "candidate" },
    data: { status: "expired", resolvedAt: now },
  });
  return res.count;
}

/**
 * Confirmed records whose deadline has passed with no bot verdict yet.
 *
 * Not a failure on its own — the bot posts its outcome a little after the
 * deadline — but a number that only ever grows means outcome messages are being
 * missed, which is otherwise invisible.
 */
export async function countAwaitingOutcome(now: Date = new Date()): Promise<number> {
  return prisma.wsbBanbets.count({
    where: { status: "open", expiresAt: { lt: now }, confirmation: "confirmed" },
  });
}

// ── API reads ────────────────────────────────────────────────────────────────

/**
 * WHAT COUNTS AS AN OFFICIAL BANBET, in one place.
 *
 * `confirmed` means r/wallstreetbets' bot published the bet; a `candidate` is a
 * price call the text extractor INFERRED from prose, which has no entry price,
 * no bot acceptance and no published outcome. Both live in this table and only
 * the first is a record, so every public statistic applies this filter — it was
 * previously applied by the Arena's own leaderboard but by none of the panels
 * here, which meant the totals, win rate, top tickers and extremes were all
 * computed over inferred guesses mixed in with records.
 *
 * Mock rows are excluded for the same reason: demo data must never be presented
 * as a real standing.
 */
const OFFICIAL = { confirmation: "confirmed", isMock: false } as const;

/**
 * Provenances whose Banbets COUNT in a statistic: permitted analytics. A Banbet
 * whose provenance is not is excluded from every total, rate and ranking here
 * (record by record), instead of withholding the whole board.
 */
function countedProvenances(): string[] {
  return analyticsEligibleProvenances();
}

/**
 * The same predicate for the raw-SQL panels, eligibility included. The names
 * come from the fixed provenance list and are checked before being inlined;
 * `IN (NULL)` matches nothing.
 */
function officialSql(): string {
  const names = countedProvenances().filter((p) => /^[a-z_]+$/.test(p)).map((p) => `'${p}'`);
  return `confirmation = 'confirmed' AND is_mock = false AND provider IN (${names.length ? names.join(", ") : "NULL"})`;
}

/**
 * A bet whose bettor was never identified — the confirmation's parent comment
 * was not collected, so there is no author to attribute it to. It is a real bet
 * and belongs in the totals, but it cannot be a row on a leaderboard of people.
 */
const UNIDENTIFIED_BETTOR = hashAuthor(null);

/**
 * Exactly the columns a public record is built from. An implicit SELECT *
 * names every column of the CURRENT schema, so a deploy running ahead of its
 * migrations failed on a column none of these responses uses (P2022).
 */
const BANBET_SELECT = {
  id: true,
  displayUsername: true,
  usernameHash: true,
  provider: true,
  ticker: true,
  operator: true,
  targetPrice: true,
  side: true,
  status: true,
  resultPct: true,
  createdAt: true,
  expiresAt: true,
  resolvedAt: true,
  subreddit: true,
  sourceUrl: true,
} as const satisfies Prisma.WsbBanbetsSelect;

type BanbetRow = Prisma.WsbBanbetsGetPayload<{ select: typeof BANBET_SELECT }>;

/**
 * Provenances a Banbet list may show: cleared for display (METADATA_ONLY or
 * above, a Banbet is derived from Reddit comments) AND permitted analytics
 * (every list here sits on a statistics surface).
 */
function shownProvenances(): string[] {
  const counted = new Set(countedProvenances());
  return provenancesPermitting("metadata_only").filter((p) => counted.has(p));
}

/** A record LIST: official Banbets whose provenance may be shown and counted. */
function shown() {
  return { ...OFFICIAL, provider: { in: shownProvenances() } };
}

/**
 * The name shown for a bettor. The Reddit username only where the record's
 * provenance permits usernames; otherwise the stable pseudonym from the hash
 * (never the hash itself). No name at all reads "Anonymous trader".
 */
function bettorName(
  displayUsername: string | null | undefined,
  usernameHash: string | null | undefined,
  provenance: string | readonly (string | null)[] | null | undefined,
): string {
  if (!usernamesAllowedFor(provenance)) {
    return usernameHash && usernameHash !== UNIDENTIFIED_BETTOR ? toAuthorHandle(usernameHash) : ANONYMOUS;
  }
  return displayUsername?.trim() || ANONYMOUS;
}

function toBanbet(row: BanbetRow): WsbBanbet {
  return {
    id: row.id,
    username: bettorName(row.displayUsername, row.usernameHash, row.provider),
    ticker: row.ticker,
    operator: row.operator as BanbetOperator,
    targetPrice: num(row.targetPrice) ?? 0,
    side: row.side as BanbetSide,
    status: row.status as BanbetStatus,
    resultPct: num(row.resultPct),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    subreddit: row.subreddit,
    sourceUrl: safeRedditLink(row.sourceUrl),
  };
}

export interface BanbetFilters {
  ticker?: string;
  side?: BanbetSide;
  limit: number;
  skip?: number;
}

/** Resolved bets, newest resolution first. */
export async function readResolvedBanbets(f: BanbetFilters): Promise<WsbBanbet[]> {
  const rows = await prisma.wsbBanbets.findMany({
    where: {
      ...shown(),
      status: { in: ["won", "lost", "expired"] },
      ...(f.ticker ? { ticker: f.ticker.toUpperCase() } : {}),
      ...(f.side ? { side: f.side } : {}),
    },
    orderBy: [{ resolvedAt: { sort: "desc", nulls: "last" } }, { expiresAt: "desc" }],
    skip: f.skip ?? 0,
    take: f.limit,
    select: BANBET_SELECT,
  });
  return rows.map(toBanbet);
}

/**
 * Open bets ordered by NEAREST deadline — that ordering is the whole point of
 * the section, so it lives in the query rather than in the client.
 */
export async function readExpiringBanbets(
  f: BanbetFilters,
  now: Date = new Date(),
): Promise<WsbBanbet[]> {
  const rows = await prisma.wsbBanbets.findMany({
    where: {
      ...shown(),
      status: "open",
      expiresAt: { gte: now },
      ...(f.ticker ? { ticker: f.ticker.toUpperCase() } : {}),
      ...(f.side ? { side: f.side } : {}),
    },
    orderBy: { expiresAt: "asc" },
    skip: f.skip ?? 0,
    take: f.limit,
    select: BANBET_SELECT,
  });
  return rows.map(toBanbet);
}

/** Every banbet belonging to one YOLOPulse account. */
export async function readBanbetsForUser(
  appUserId: string,
  limit: number,
): Promise<WsbBanbet[]> {
  const rows = await prisma.wsbBanbets.findMany({
    where: { appUserId, provider: { in: shownProvenances() } },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: BANBET_SELECT,
  });
  return rows.map(toBanbet);
}

export interface BanbetStanding {
  username: string;
  wins: number;
  losses: number;
  expired: number;
  resolved: number;
  /** Wins over DECIDED bets. Null until one has been won or lost. */
  winRatePct: number | null;
  /** Average result across resolved bets, null when none carried a result. */
  avgResultPct: number | null;
}

/**
 * Standings across resolved banbets.
 *
 * Ranked by WINS first and win-rate second: one lucky 1-for-1 call must not
 * outrank a trader who resolved thirty. Only resolved bets count — an open bet
 * has no outcome to score. Aggregated over the most recent `sampleSize`
 * resolutions so the query stays bounded on a table that only grows.
 */
export async function readBanbetLeaderboard(limit: number): Promise<BanbetStanding[]> {
  const rows = await prisma.$queryRawUnsafe<
    {
      username_hash: string;
      display_username: string | null;
      provenances: (string | null)[] | null;
      wins: bigint;
      losses: bigint;
      expired: bigint;
      avg_result: number | null;
    }[]
  >(
    `SELECT username_hash,
            max(display_username)                            AS display_username,
            array_agg(DISTINCT provider)                     AS provenances,
            count(*) FILTER (WHERE status = 'won')           AS wins,
            count(*) FILTER (WHERE status = 'lost')          AS losses,
            count(*) FILTER (WHERE status = 'expired')       AS expired,
            avg(result_pct) FILTER (WHERE result_pct IS NOT NULL) AS avg_result
       FROM wsb_banbets
      WHERE status IN ('won','lost','expired')
        AND ${officialSql()}
        AND username_hash <> $1
        -- AND the per-bet unresolved keys. Each is unique by design, so
        -- without this every bet whose bettor was never identified becomes its
        -- own one-row "Anonymous trader" entry on a board of people.
        AND left(username_hash, 11) <> 'unresolved_'
      GROUP BY username_hash
      ORDER BY count(*) FILTER (WHERE status = 'won') DESC, count(*) DESC
      LIMIT $2`,
    UNIDENTIFIED_BETTOR,
    limit,
  );

  return rows
    .map((r) => {
      const wins = Number(r.wins);
      const losses = Number(r.losses);
      const expired = Number(r.expired);
      const decided = wins + losses;
      return {
        username: bettorName(r.display_username, r.username_hash, r.provenances ?? []),
        wins,
        losses,
        expired,
        resolved: wins + losses + expired,
        // DECIDED BETS ONLY IN THE DENOMINATOR. An expired bet is one the bot
        // never called either way, so counting it below the line reported a
        // trader who went 1-0 with two expiries as 33% — a losing record
        // invented out of missing data. Null, not zero, when nothing has been
        // decided: "no decided bets" and "lost them all" are different.
        winRatePct: decided > 0 ? Math.round((wins / decided) * 1000) / 10 : null,
        avgResultPct:
          r.avg_result === null || !Number.isFinite(Number(r.avg_result))
            ? null
            : Math.round(Number(r.avg_result) * 10) / 10,
      };
    })
    .sort(
      (a, b) =>
        b.wins - a.wins || (b.winRatePct ?? -1) - (a.winRatePct ?? -1) || b.resolved - a.resolved,
    );
}

/**
 * THE OVERVIEW DASHBOARD, AGGREGATED IN THE DATABASE.
 *
 * WHY NOT IN THE CLIENT. Every number on this page — the totals, the win rate,
 * the per-ticker and per-user standings, the extremes — is computed over EVERY
 * stored banbet, not over the handful a page happens to show. Shipping rows to
 * the browser to add them up there would make each statistic silently mean
 * "…among the 25 rows you can see", which is a different and wrong claim; it
 * would also grow without bound as the corpus does.
 *
 * So the counts are SQL aggregates and the panels are small `LIMIT`ed reads.
 * The whole dashboard is a handful of queries whose cost does not move as the
 * table grows.
 *
 * WHAT "AVERAGE RETURN" CAN HONESTLY MEAN HERE. `result_pct` is populated only
 * where the source actually published an outcome percentage. Rows without one
 * are EXCLUDED from the average rather than counted as zero — a bet whose
 * return was never recorded is not a bet that returned nothing, and folding it
 * in as 0% would drag every average toward zero in proportion to how much of
 * the history is unrecorded.
 */

export interface BanbetOverviewSummary {
  total: number;
  active: number;
  won: number;
  lost: number;
  expired: number;
  /** Wins as a share of DECIDED (won + lost) bets. Null until one decides. */
  winRate: number | null;
  avgWonReturn: number | null;
  avgLostReturn: number | null;
  /** Banbets opened in the last 30 days — the "+N this month" line. */
  openedLast30d: number;
  /**
   * Confirmed records whose deadline has passed with no bot verdict yet. These
   * sit in `active` because they are still open, and they are surfaced
   * separately so "awaiting the bot" is never read as "still running".
   */
  awaitingOutcome: number;
}

export interface BanbetTickerStanding {
  ticker: string;
  totalBets: number;
  resolved: number;
  winRate: number | null;
  avgReturn: number | null;
}

export interface BanbetExtreme {
  id: string;
  username: string;
  ticker: string;
  returnPct: number;
  resolvedAt: string | null;
  sourceUrl: string | null;
}

/** The anonymous label, in one place so every panel agrees on it. */
const ANONYMOUS = "Anonymous trader";


/** Counts and averages across the WHOLE table, in one round trip. */
export async function readBanbetSummary(): Promise<BanbetOverviewSummary> {
  const rows = await prisma.$queryRaw<
    {
      total: bigint;
      active: bigint;
      won: bigint;
      lost: bigint;
      expired: bigint;
      opened_30d: bigint;
      awaiting: bigint;
      avg_won: number | null;
      avg_lost: number | null;
    }[]
  >`
    SELECT count(*)                                              AS total,
           count(*) FILTER (WHERE status = 'open')               AS active,
           count(*) FILTER (WHERE status = 'won')                AS won,
           count(*) FILTER (WHERE status = 'lost')               AS lost,
           count(*) FILTER (WHERE status = 'expired')            AS expired,
           count(*) FILTER (WHERE created_at >= now() - interval '30 days')
                                                                 AS opened_30d,
           count(*) FILTER (WHERE status = 'open' AND expires_at < now())
                                                                 AS awaiting,
           -- Averaged over rows that HAVE a recorded result only; see above.
           avg(result_pct) FILTER (WHERE status = 'won'  AND result_pct IS NOT NULL)
                                                                 AS avg_won,
           avg(result_pct) FILTER (WHERE status = 'lost' AND result_pct IS NOT NULL)
                                                                 AS avg_lost
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false
       AND provider = ANY(${countedProvenances()}::text[])`;

  const r = rows[0];
  const n = (v: bigint | undefined): number => (v === undefined ? 0 : Number(v));

  const won = n(r?.won);
  const lost = n(r?.lost);
  const expired = n(r?.expired);
  const decided = won + lost;

  const round1 = (v: number | null | undefined): number | null =>
    v === null || v === undefined || !Number.isFinite(Number(v))
      ? null
      : Math.round(Number(v) * 10) / 10;

  return {
    total: n(r?.total),
    active: n(r?.active),
    won,
    lost,
    expired,
    // DECIDED bets only. An expired bet is one the bot never called either
    // way; putting it in the denominator made missing data look like losing.
    // Null, not zero, until something decides: "nothing has been decided" and
    // "every decided bet lost" must not render as the same 0%.
    winRate: decided > 0 ? Math.round((won / decided) * 1000) / 10 : null,
    avgWonReturn: round1(r?.avg_won),
    avgLostReturn: round1(r?.avg_lost),
    openedLast30d: n(r?.opened_30d),
    awaitingOutcome: n(r?.awaiting),
  };
}

/** Most-bet tickers, ranked over the whole table. */
export async function readBanbetTopTickers(limit = 5): Promise<BanbetTickerStanding[]> {
  const rows = await prisma.$queryRaw<
    {
      ticker: string;
      total_bets: bigint;
      resolved: bigint;
      wins: bigint;
      decided: bigint;
      avg_return: number | null;
    }[]
  >`
    SELECT ticker,
           count(*)                                                   AS total_bets,
           count(*) FILTER (WHERE status IN ('won','lost','expired')) AS resolved,
           count(*) FILTER (WHERE status = 'won')                     AS wins,
           count(*) FILTER (WHERE status IN ('won','lost'))           AS decided,
           avg(result_pct) FILTER (WHERE result_pct IS NOT NULL)      AS avg_return
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false
       AND provider = ANY(${countedProvenances()}::text[])
     GROUP BY ticker
     ORDER BY count(*) DESC, ticker ASC
     LIMIT ${limit}`;

  return rows.map((r) => {
    const resolved = Number(r.resolved);
    const decided = Number(r.decided);
    return {
      ticker: r.ticker,
      totalBets: Number(r.total_bets),
      resolved,
      winRate: decided > 0 ? Math.round((Number(r.wins) / decided) * 1000) / 10 : null,
      avgReturn:
        r.avg_return === null || !Number.isFinite(Number(r.avg_return))
          ? null
          : Math.round(Number(r.avg_return) * 10) / 10,
    };
  });
}

/**
 * The best and worst single calls on record.
 *
 * Only rows with a recorded result can appear: an extreme is by definition a
 * measured number, and a bet whose return was never published cannot be one.
 */
export async function readBanbetExtremes(limit = 5): Promise<{
  gains: BanbetExtreme[];
  losses: BanbetExtreme[];
}> {
  const select = {
    id: true,
    displayUsername: true,
    usernameHash: true,
    provider: true,
    ticker: true,
    resultPct: true,
    resolvedAt: true,
    sourceUrl: true,
  } as const;
  const where = {
    ...shown(),
    resultPct: { not: null },
    status: { in: ["won", "lost", "expired"] },
  };

  const [top, bottom] = await Promise.all([
    prisma.wsbBanbets.findMany({
      where,
      orderBy: { resultPct: "desc" },
      take: limit,
      select,
    }),
    prisma.wsbBanbets.findMany({
      where,
      orderBy: { resultPct: "asc" },
      take: limit,
      select,
    }),
  ]);

  const map = (rows: typeof top): BanbetExtreme[] =>
    rows
      .map((r) => ({
        id: r.id,
        username: bettorName(r.displayUsername, r.usernameHash, r.provider),
        ticker: r.ticker,
        returnPct: num(r.resultPct) ?? 0,
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
        sourceUrl: safeRedditLink(r.sourceUrl),
      }))
      // A "biggest gain" must actually be a gain. With a thin corpus the
      // descending scan can otherwise surface losses at the top of the gains
      // panel, which reads as a bug even though the ordering is right.
      .filter((r) => Number.isFinite(r.returnPct));

  return {
    gains: map(top).filter((r) => r.returnPct > 0),
    losses: map(bottom).filter((r) => r.returnPct < 0),
  };
}

/** Provenance of the freshest stored banbet, for the response envelope. */
export async function readBanbetsMeta(): Promise<{
  provider: string;
  source: string;
  isMock: boolean;
  updatedAt: string | null;
} | null> {
  const row = await prisma.wsbBanbets.findFirst({ orderBy: { fetchedAt: "desc" } });
  if (!row) return null;
  return {
    provider: row.provider ?? "mock",
    source: row.source ?? row.provider ?? "mock",
    isMock: row.isMock,
    updatedAt: row.fetchedAt.toISOString(),
  };
}

/** True when any stored banbet is real data — drives the demo badge. */
export async function hasRealBanbets(): Promise<boolean> {
  const real = await prisma.wsbBanbets.count({ where: { isMock: false } });
  return real > 0;
}
