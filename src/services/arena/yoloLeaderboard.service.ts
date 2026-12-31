import { identities } from '../../community/profiles.js';
import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { toAuthorHandle } from "../../realtime/discussionEvents.js";
import { analyticsEligibleProvenances, usernamesAllowedFor } from "../social/redditContentPresentation.service.js";
import { YOLO_SCORE_CONFIG } from "./yoloScore.config.js";
import { yoloPeriodBounds, type YoloPeriod } from "./yoloPeriods.js";

/**
 * Source rankings stay independent. The gated Global board reads the same records.
 *
 * RANKED BY YOLO SCORE, NOT WIN RATE. Win rate answers "how often is this user
 * right?"; the score answers "how impressive were the calls?". Both are shown,
 * because a 90% win rate on trivial targets and a 55% win rate on wild ones are
 * different achievements and neither number alone distinguishes them.
 *
 * A PERIOD IS KEYED ON RESOLUTION. Every aggregate below filters `resolved_at`,
 * not `created_at` — see yoloPeriods for why.
 */

export const BET_TYPES = ["banbet", "yolopulse"] as const;
export type BetType = (typeof BET_TYPES)[number];

export function isBetType(value: unknown): value is BetType {
  return typeof value === "string" && (BET_TYPES as readonly string[]).includes(value);
}

export const BET_STATUS_FILTERS = ["all", "active", "won", "lost"] as const;
export type BetStatusFilter = (typeof BET_STATUS_FILTERS)[number];

export function isBetStatusFilter(value: unknown): value is BetStatusFilter {
  return typeof value === "string" && (BET_STATUS_FILTERS as readonly string[]).includes(value);
}

export const LEADERBOARD_SORTS = [
  "score",
  "wins",
  "losses",
  "winRate",
  "avgMove",
  "avgWinTime",
  "bestScore",
  "avgScore",
  "bets",
  "handle",
] as const;
export type LeaderboardSort = (typeof LEADERBOARD_SORTS)[number];

export function isLeaderboardSort(value: unknown): value is LeaderboardSort {
  return typeof value === "string" && (LEADERBOARD_SORTS as readonly string[]).includes(value);
}

export interface LeaderboardRow {
  /**
   * THE OFFICIAL YOLO SCORE RANK, always. Re-sorting the table by win rate or
   * average move changes the ORDER OF THE ROWS and nothing else: the number
   * beside a user is their standing on the board, not their position in the
   * current view. A rank that renumbered itself per column would quietly tell
   * a user they were third when they were thirtieth.
   */
  rank: number | null;
  /** Display handle: a Reddit username for banbets, a YOLOPulse name for ours. */
  avatar?: string | null;
  handle: string;
  /**
   * The key for looking this user's history up, which is their PUBLIC handle —
   * never the internal author hash. A hash is a pseudonym the pipeline uses
   * internally and has no business on the wire.
   */
  profileKey: string | null;
  bets: number;
  wins: number;
  losses: number;
  /**
   * Resolved by the bot as neither a win nor a loss. Reported separately
   * because it is NOT a defeat and must not be read as one.
   */
  expired: number;
  /**
   * Wins over DECIDED bets (wins + losses). Null rather than 0 when nothing
   * has been decided — "no data" is not "0%". Expiries are excluded from the
   * denominator: they are missing verdicts, not losses.
   */
  winRate: number | null;
  /** Null when nothing in the window could be scored — never 0. */
  yoloScore: number | null;
  /** How many of this user's bets in the window carry a score. */
  scoredBets: number;
  avgDifficulty: number | null;
  /** Mean score across this user's SCORED bets — quality, not participation. */
  avgScore: number | null;
  /** Mean target move across their bets, in percent. */
  avgTargetMovePct: number | null;
  /** Mean time their WINNING bets took, in seconds. */
  avgWinningDurationSeconds: number | null;
  bestBet: {
    ticker: string;
    movePercent: number | null;
    score: number | null;
  } | null;
  currentStreak: number;
  /** "won" | "lost" | null — what the streak is made of. */
  streakKind: "won" | "lost" | null;
  lastBetAt: string | null;
  lastBetStatus: string | null;
  /**
   * True when too few bets have resolved to rank the user honestly. One win
   * out of one bet is not a 100% record, it is an anecdote.
   */
  provisional: boolean;
}

export interface LeaderboardResult {
  rows: LeaderboardRow[];
  meta: {
    type: BetType;
    period: YoloPeriod;
    periodLabel: string;
    periodStart: string | null;
    periodEnd: string;
    total: number;
    page: number;
    pageSize: number;
    minResolvedBetsForRanking: number;
    scoringVersion: string | null;
    /** Echoed so the client can light the right column header. */
    sort: LeaderboardSort;
    direction: "asc" | "desc";
  };
}

interface AggregateRow {
  user_key: string;
  avatar?: string | null;
  handle: string | null;
  /** Banbets only: every provider this trader's records came from. */
  provenances?: (string | null)[] | null;
  bets: bigint;
  wins: bigint;
  losses: bigint;
  expired: bigint;
  yolo_score: Prisma.Decimal | null;
  scored_bets: bigint;
  avg_difficulty: Prisma.Decimal | null;
  avg_score: Prisma.Decimal | null;
  avg_move: Prisma.Decimal | null;
  avg_win_seconds: Prisma.Decimal | null;
  best_score: Prisma.Decimal | null;
  best_ticker: string | null;
  best_move: Prisma.Decimal | null;
  last_bet_at: Date | null;
  last_bet_status: string | null;
  scoring_version: string | null;
}

/**
 * The aggregate, in ONE SQL statement per ecosystem.
 *
 * Deliberately not "load every bet and reduce in Node": a popular month is tens
 * of thousands of rows, and the ordering has four tie-breakers that Postgres
 * can apply during the sort rather than after transferring everything.
 */
function aggregateSql(type: BetType, start: Date | null, end: Date): Prisma.Sql {
  const windowClause =
    start === null
      ? Prisma.sql`b.resolved_at IS NOT NULL AND b.resolved_at < ${end}`
      : Prisma.sql`b.resolved_at >= ${start} AND b.resolved_at < ${end}`;

  if (type === "yolopulse") {
    return Prisma.sql`
      SELECT
        b.user_id::text AS user_key,
        NULL::text AS avatar, CASE WHEN p.blocked THEN 'Trader'
          ELSE COALESCE(NULLIF(u.display_name, ''), 'Trader ' || left(p.public_id::text, 6)) END AS handle,
        count(*)::bigint AS bets,
        count(*) FILTER (WHERE b.status = 'won')::bigint AS wins,
        count(*) FILTER (WHERE b.status = 'lost')::bigint AS losses,
        0::bigint AS expired,
        COALESCE(sum(b.score_delta), 0) AS yolo_score,
        count(*) FILTER (WHERE b.score_delta IS NOT NULL)::bigint AS scored_bets,
        avg(b.difficulty) AS avg_difficulty,
        avg(b.score_delta) FILTER (WHERE b.scoring_version IS NOT NULL) AS avg_score,
        avg(abs(b.target_price - b.entry_price) / NULLIF(b.entry_price, 0) * 100) AS avg_move,
        NULL::numeric AS avg_win_seconds,
        max(b.score_delta) FILTER (WHERE b.status = 'won') AS best_score,
        (array_agg(b.ticker ORDER BY b.score_delta DESC NULLS LAST))[1] AS best_ticker,
        (array_agg(
           abs(b.target_price - b.entry_price) / NULLIF(b.entry_price, 0) * 100
           ORDER BY b.score_delta DESC NULLS LAST))[1] AS best_move,
        max(b.resolved_at) AS last_bet_at,
        (array_agg(b.status ORDER BY b.resolved_at DESC))[1] AS last_bet_status,
        (array_agg(b.scoring_version ORDER BY b.resolved_at DESC))[1] AS scoring_version
      FROM yolo_bets b
      LEFT JOIN app_users u ON u.id = b.user_id
      LEFT JOIN community_profiles p ON p.user_id = b.user_id
      WHERE ${windowClause}
        AND b.status IN ('won','lost')
      GROUP BY b.user_id, u.display_name,p.public_id,p.blocked`;
  }

  // BANBETS. Only `confirmed` rows count: a bare !banbet comment is a
  // candidate until the WSB bot's reply shows the bet was accepted, and
  // scoring unaccepted comments would invent a record nobody kept.
  return Prisma.sql`
    SELECT
      b.username_hash AS user_key,
      -- NO HASH IN THE OUTPUT. This used to fall back to a slice of the author
      -- hash, which put an internal pseudonym on a public page for no gain.
      --
      -- max(), and the GROUP BY is on the hash ALONE. Grouping on the handle as
      -- well would split one trader into two rows the moment any of their bets
      -- carried a null handle -- same person, half a record each, twice on the
      -- board.
      max(b.display_username) AS handle,
      array_agg(DISTINCT b.provider) AS provenances,
      count(*)::bigint AS bets,
      count(*) FILTER (WHERE b.status = 'won')::bigint AS wins,
      -- LOSSES ARE LOSSES ONLY. Expired bets used to be folded in here, which
      -- turned "the bot never called this one either way" into a defeat on a
      -- public scoreboard. An expiry scores nothing (see banbetScore.service)
      -- and is counted in its own column instead.
      count(*) FILTER (WHERE b.status = 'lost')::bigint AS losses,
      count(*) FILTER (WHERE b.status = 'expired')::bigint AS expired,
      COALESCE(sum(b.score_delta), 0) AS yolo_score,
      count(*) FILTER (WHERE b.score_delta IS NOT NULL)::bigint AS scored_bets,
      avg(b.difficulty) AS avg_difficulty,
      -- Averaged over SCORED rows only. Including unscored ones would divide a
      -- real total by a larger count and understate every trader's average.
      avg(b.score_delta) FILTER (WHERE b.scoring_version IS NOT NULL) AS avg_score,
      avg(b.target_move) AS avg_move,
      -- Winning bets only: how long a LOSS ran says nothing about how quickly
      -- this trader is right, which is the question the column answers.
      avg(b.duration_seconds) FILTER (WHERE b.status = 'won') AS avg_win_seconds,
      max(b.score_delta) FILTER (WHERE b.status = 'won') AS best_score,
      (array_agg(b.ticker ORDER BY b.score_delta DESC NULLS LAST))[1] AS best_ticker,
      (array_agg(
         abs(b.target_price - b.entry_price) / NULLIF(b.entry_price, 0) * 100
         ORDER BY b.score_delta DESC NULLS LAST))[1] AS best_move,
      max(b.resolved_at) AS last_bet_at,
      (array_agg(b.status ORDER BY b.resolved_at DESC))[1] AS last_bet_status,
      (array_agg(b.scoring_version ORDER BY b.resolved_at DESC))[1] AS scoring_version
    FROM wsb_banbets b
    WHERE ${windowClause}
      AND b.confirmation = 'confirmed'
      AND b.is_mock = false
      -- Only Banbets whose provenance is permitted analytics are ranked.
      AND b.provider = ANY(${analyticsEligibleProvenances()}::text[])
      -- The awaiting_outcome state is deliberately absent: a bet past its
      -- deadline with no verdict from the bot is unresolved, and an unresolved
      -- bet has nothing to contribute to a ranking.
      AND b.status IN ('won','lost','expired')
      -- A BET WITH NO KNOWN BETTOR IS NOT A PERSON. It is a real bet and it
      -- stays in the totals, but it cannot be a row on a leaderboard of
      -- traders. Both forms are excluded: the per-bet unresolved key and the
      -- legacy shared placeholder that preceded it.
      AND left(b.username_hash, 11) <> 'unresolved_'
      AND b.username_hash <> 'anon_unknown'
    GROUP BY b.username_hash`;
}

const toNumber = (d: Prisma.Decimal | null): number | null => (d === null ? null : Number(d));

export async function readYoloLeaderboard(params: {
  type: BetType;
  period: YoloPeriod;
  page?: number;
  pageSize?: number;
  search?: string;
  sort?: LeaderboardSort;
  direction?: "asc" | "desc";
  now?: Date;
}): Promise<LeaderboardResult> {
  const { type, period } = params;
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));
  const sort: LeaderboardSort = params.sort ?? "score";
  const direction = params.direction ?? (sort === "handle" ? "asc" : "desc");
  const window = yoloPeriodBounds(period, params.now ?? new Date());

  const raw = await prisma.$queryRaw<AggregateRow[]>(aggregateSql(type, window.start, window.end));
  // A Reddit username is shown only where every provider the trader's records
  // came from is permitted usernames; otherwise the stable pseudonym from the
  // hash. Replaced BEFORE search, so searching cannot probe a hidden name.
  const rows = type === "banbet"
    ? raw.map((r) =>
        usernamesAllowedFor(r.provenances ?? []) ? r : { ...r, handle: toAuthorHandle(r.user_key) },
      )
    : raw;

  // SEARCH RUNS BEFORE RANKING, on the server. A handle is matched
  // case-insensitively as a substring, which is what a user typing three
  // letters of a name expects; the best-bet ticker is matched too so "TSLA"
  // finds the people who called it.
  const search = params.search?.trim().toLowerCase() ?? "";
  const filtered = search
    ? rows.filter(
        (r) =>
          (r.handle ?? "").toLowerCase().includes(search) ||
          (r.best_ticker ?? "").toLowerCase().includes(search),
      )
    : rows;

  const mapped = filtered.map((r) => {
    const bets = Number(r.bets);
    const wins = Number(r.wins);
    const losses = Number(r.losses);
    const expired = Number(r.expired);
    /** Bets the bot actually called one way or the other. */
    const decided = wins + losses;
    const resolved = decided + expired;
    return {
      userKey: r.user_key,
      // No handle means no public identity to show. "Anonymous trader" is the
      // truthful label; the alternative was a slice of the author hash.
      avatar: r.avatar ?? null,
      handle: r.handle?.trim() || "Anonymous trader",
      profileKey: r.handle?.trim() || null,
      bets,
      wins,
      losses,
      expired,
      // NULL, not 0, when nothing has been DECIDED. "0%" is a claim about a
      // record that does not exist, and an expiry is not a loss.
      winRate: decided > 0 ? Math.round((wins / decided) * 1000) / 10 : null,
      // NULL, NOT ZERO, when none of this user's bets could be scored. A
      // banbet whose entry price or volatility could not be reconstructed has
      // no score; printing "0" would say the calls were worthless rather than
      // unmeasured, and would sort an unscored veteran below a single lucky win.
      yoloScore: Number(r.scored_bets) > 0 ? Math.round(Number(r.yolo_score ?? 0) * 100) / 100 : null,
      scoredBets: Number(r.scored_bets),
      avgDifficulty: (() => {
        const d = toNumber(r.avg_difficulty);
        return d === null ? null : Math.round(d * 100) / 100;
      })(),
      avgScore: (() => {
        const v = toNumber(r.avg_score);
        return v === null ? null : Math.round(v * 100) / 100;
      })(),
      avgTargetMovePct: (() => {
        const v = toNumber(r.avg_move);
        return v === null ? null : Math.round(v * 100) / 100;
      })(),
      avgWinningDurationSeconds: (() => {
        const v = toNumber(r.avg_win_seconds);
        return v === null ? null : Math.round(v);
      })(),
      bestBet: r.best_ticker
        ? {
            ticker: r.best_ticker,
            movePercent: (() => {
              const m = toNumber(r.best_move);
              return m === null ? null : Math.round(m * 10) / 10;
            })(),
            score: (() => {
              const s = toNumber(r.best_score);
              return s === null ? null : Math.round(s * 100) / 100;
            })(),
          }
        : null,
      // Streaks need per-bet ordering, which the aggregate deliberately does
      // not carry; filled in below for the visible page only.
      currentStreak: 0,
      streakKind: null as "won" | "lost" | null,
      lastBetAt: r.last_bet_at?.toISOString() ?? null,
      lastBetStatus: r.last_bet_status,
      provisional: resolved < YOLO_SCORE_CONFIG.minResolvedBetsForRanking,
      scoringVersion: r.scoring_version,
    };
  });

  /**
   * ORDERING. Score first; the tie-breakers exist because a tie on score with
   * no further rule would order users by whatever Postgres happened to return,
   * and a leaderboard that reshuffles on refresh is not a leaderboard.
   *
   * Provisional users are sorted BELOW every ranked one regardless of score:
   * one lucky bet must never top the board.
   */
  mapped.sort((a, b) => {
    if (a.provisional !== b.provisional) return a.provisional ? 1 : -1;
    // An unscored record sorts below every scored one: it is not a zero, it is
    // an unknown, and an unknown cannot outrank a measurement.
    const aScored = a.yoloScore !== null;
    const bScored = b.yoloScore !== null;
    if (aScored !== bScored) return aScored ? -1 : 1;
    if (aScored && bScored && b.yoloScore !== a.yoloScore) {
      return (b.yoloScore as number) - (a.yoloScore as number);
    }
    if (b.wins !== a.wins) return b.wins - a.wins;
    const ad = a.avgDifficulty ?? 0;
    const bd = b.avgDifficulty ?? 0;
    if (bd !== ad) return bd - ad;
    const aw = a.winRate ?? 0;
    const bw = b.winRate ?? 0;
    if (bw !== aw) return bw - aw;
    return b.wins + b.losses - (a.wins + a.losses) || a.userKey.localeCompare(b.userKey);
  });

  /**
   * THE OFFICIAL RANK IS FROZEN HERE, after the score ordering and before any
   * column sort. Everything below only changes which rows appear and in what
   * order; the number each user carries is their standing on the board.
   */
  const ranked = mapped.map((row, index) => ({
    ...row,
    officialRank: row.provisional ? null : index + 1,
  }));

  /**
   * SECONDARY COLUMN SORT. Nulls always sink, in both directions: a user whose
   * average winning time is unknown has not "won instantly", and floating them
   * to the top of an ascending sort would say exactly that.
   */
  const sorted = ranked.slice();
  if (sort !== "score") {
    const sign = direction === "asc" ? 1 : -1;
    const value = (r: (typeof ranked)[number]): number | string | null => {
      switch (sort) {
        case "wins":
          return r.wins;
        case "losses":
          return r.losses;
        case "winRate":
          return r.winRate;
        case "avgMove":
          return r.avgTargetMovePct;
        case "avgWinTime":
          return r.avgWinningDurationSeconds;
        case "bestScore":
          return r.bestBet?.score ?? null;
        case "avgScore":
          return r.avgScore;
        case "bets":
          return r.bets;
        case "handle":
          return r.handle.toLowerCase();
        default:
          return null;
      }
    };
    sorted.sort((a, b) => {
      const av = value(a);
      const bv = value(b);
      if (av === null && bv === null) return (a.officialRank ?? 1e9) - (b.officialRank ?? 1e9);
      if (av === null) return 1;
      if (bv === null) return -1;
      if (typeof av === "string" || typeof bv === "string") {
        return sign * String(av).localeCompare(String(bv));
      }
      if (av !== bv) return sign * (av - bv);
      // Ties fall back to the board's own order, so the view is stable.
      return (a.officialRank ?? 1e9) - (b.officialRank ?? 1e9);
    });
  } else if (direction === "asc") {
    // An explicit ascending score sort shows the bottom of the board, which is
    // a legitimate thing to want to look at.
    sorted.reverse();
  }

  const total = sorted.length;
  const start = (page - 1) * pageSize;
  const visible = sorted.slice(start, start + pageSize);

  const streaks = await currentStreaks(
    type,
    visible.map((v) => v.userKey),
    window.end,
  );

  const profiles=await identities(type==="yolopulse"?visible.map(v=>v.userKey):[]);
  const rowsOut: LeaderboardRow[] = visible.map((v) => {
    const streak = streaks.get(v.userKey);
    return {
      // A provisional user carries NO rank number — showing "#1 (provisional)"
      // still reads as first place at a glance. And this is the SCORE rank,
      // computed before any column sort, so it never moves with the view.
      rank: v.officialRank,
      avatar: v.avatar,
      identity:profiles.get(v.userKey),
      handle: profiles.get(v.userKey)?.handle??v.handle,
      profileKey: v.profileKey,
      bets: v.bets,
      wins: v.wins,
      losses: v.losses,
      expired: v.expired,
      winRate: v.winRate,
      yoloScore: v.yoloScore,
      scoredBets: v.scoredBets,
      avgDifficulty: v.avgDifficulty,
      avgScore: v.avgScore,
      avgTargetMovePct: v.avgTargetMovePct,
      avgWinningDurationSeconds: v.avgWinningDurationSeconds,
      bestBet: v.bestBet,
      currentStreak: streak?.count ?? 0,
      streakKind: streak?.kind ?? null,
      lastBetAt: v.lastBetAt,
      lastBetStatus: v.lastBetStatus,
      provisional: v.provisional,
    };
  });

  return {
    rows: rowsOut,
    meta: {
      type,
      period,
      periodLabel: window.label,
      periodStart: window.start?.toISOString() ?? null,
      periodEnd: window.end.toISOString(),
      total,
      page,
      pageSize,
      minResolvedBetsForRanking: YOLO_SCORE_CONFIG.minResolvedBetsForRanking,
      scoringVersion: visible[0]?.scoringVersion ?? null,
      sort,
      direction,
    },
  };
}

/**
 * The current run of wins or losses, most recent first.
 *
 * Computed only for the rows actually on screen. A streak is per-bet ordering
 * information that the group-by cannot produce, and computing it for every
 * user in a long window to show twenty-five of them would be most of the
 * query's cost spent on rows nobody sees.
 */
async function currentStreaks(
  type: BetType,
  userKeys: string[],
  before: Date,
): Promise<Map<string, { count: number; kind: "won" | "lost" }>> {
  const out = new Map<string, { count: number; kind: "won" | "lost" }>();
  if (userKeys.length === 0) return out;

  const rows =
    type === "yolopulse"
      ? await prisma.$queryRaw<{ user_key: string; status: string }[]>(Prisma.sql`
          SELECT user_id::text AS user_key, status
            FROM yolo_bets
           WHERE user_id::text IN (${Prisma.join(userKeys)})
             AND status IN ('won','lost')
             AND resolved_at IS NOT NULL AND resolved_at < ${before}
           ORDER BY user_id, resolved_at DESC`)
      : await prisma.$queryRaw<{ user_key: string; status: string }[]>(Prisma.sql`
          SELECT username_hash AS user_key, status
            FROM wsb_banbets
           WHERE username_hash IN (${Prisma.join(userKeys)})
             AND confirmation = 'confirmed'
             AND provider = ANY(${analyticsEligibleProvenances()}::text[])
             AND status IN ('won','lost','expired')
             AND resolved_at IS NOT NULL AND resolved_at < ${before}
           ORDER BY username_hash, resolved_at DESC`);

  // Rows arrive newest-first per user. The streak is the LEADING run: count
  // while the result matches the most recent one, then stop for that user.
  const closed = new Set<string>();
  for (const row of rows) {
    if (closed.has(row.user_key)) continue;
    const kind: "won" | "lost" = row.status === "won" ? "won" : "lost";
    const existing = out.get(row.user_key);
    if (!existing) {
      out.set(row.user_key, { count: 1, kind });
      continue;
    }
    if (existing.kind === kind) existing.count += 1;
    else closed.add(row.user_key);
  }

  return out;
}

export interface ArenaSummaryCards {
  totalBets: number;
  activeBets: number;
  participants: number;
  /** Resolution rate for banbets; highest score for YOLOPulse. */
  resolutionRate: number | null;
  highestYoloScore: number | null;
}

/** The four cards above the table. Window-scoped like the board itself. */
export async function readArenaSummary(
  type: BetType,
  period: YoloPeriod,
  now: Date = new Date(),
): Promise<ArenaSummaryCards> {
  const window = yoloPeriodBounds(period, now);
  const createdClause =
    window.start === null
      ? Prisma.sql`TRUE`
      : Prisma.sql`created_at >= ${window.start} AND created_at < ${window.end}`;

  if (type === "yolopulse") {
    const [row] = await prisma.$queryRaw<
      { total: bigint; active: bigint; traders: bigint; best: Prisma.Decimal | null }[]
    >(Prisma.sql`
      SELECT count(*)::bigint AS total,
             count(*) FILTER (WHERE status = 'active')::bigint AS active,
             count(DISTINCT user_id)::bigint AS traders,
             max(score_delta) AS best
        FROM yolo_bets
       WHERE ${createdClause}`);
    return {
      totalBets: Number(row?.total ?? 0),
      activeBets: Number(row?.active ?? 0),
      participants: Number(row?.traders ?? 0),
      resolutionRate: null,
      highestYoloScore: row?.best === null || row?.best === undefined ? null : Number(row.best),
    };
  }

  const [row] = await prisma.$queryRaw<
    { total: bigint; active: bigint; users: bigint; resolved: bigint }[]
  >(Prisma.sql`
    SELECT count(*)::bigint AS total,
           count(*) FILTER (WHERE status = 'open')::bigint AS active,
           -- IDENTIFIED BETTORS ONLY. Every bet whose bettor is unknown now
           -- carries a key of its own -- which is right for keeping them
           -- separable, and wrong for a DISTINCT count, where it would report
           -- several hundred unattributed bets as several hundred traders.
           count(DISTINCT username_hash) FILTER (
             WHERE left(username_hash, 11) <> 'unresolved_'
               AND username_hash <> 'anon_unknown'
           )::bigint AS users,
           count(*) FILTER (WHERE status IN ('won','lost','expired'))::bigint AS resolved
      FROM wsb_banbets
      -- THE SAME PREDICATE THE BOARD USES. Without it these cards counted
      -- prose-extracted CANDIDATES and demo rows: a "Total Banbets" figure
      -- larger than the number of bets the WSB bot ever confirmed, sitting
      -- directly above a table that correctly excluded them.
     WHERE confirmation = 'confirmed'
       AND is_mock = false
       AND provider = ANY(${analyticsEligibleProvenances()}::text[])
       AND ${createdClause}`);

  const total = Number(row?.total ?? 0);
  const resolved = Number(row?.resolved ?? 0);
  return {
    totalBets: total,
    activeBets: Number(row?.active ?? 0),
    participants: Number(row?.users ?? 0),
    // Null, not 0, when there is nothing to take a percentage of.
    resolutionRate: total > 0 ? Math.round((resolved / total) * 1000) / 10 : null,
    highestYoloScore: null,
  };
}
