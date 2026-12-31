import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { hashAuthor } from "../../repositories/redditContent.repository.js";
import { toAuthorHandle } from "../../realtime/discussionEvents.js";
import {
  analyticsEligibleProvenances,
  provenancesPermitting,
  safeRedditLink,
  usernamesAllowedFor,
} from "../social/redditContentPresentation.service.js";

/** The pseudonymous handle the board shows: `anon_` + 6 hex of the hash. */
const PSEUDONYM = /^anon_[0-9a-f]{6}$/i;
import { SCORE_VERSION } from "./banbetScore.config.js";

/**
 * ONE REDDITOR'S BANBET HISTORY.
 *
 * TWO RECORDS, NEVER BLENDED. r/wallstreetbets' bot publishes a running tally
 * with each verdict -- "16W - 2L, 89%" -- which is that user's WHOLE history on
 * the subreddit, including every bet placed before YOLOPulse was watching.
 * Beside it sits what YOLOPulse actually captured and scored. They routinely
 * disagree, and the honest thing is to show both and say which is which: a
 * trader who is 16-2 officially and 3-0 here has not been caught cheating, we
 * simply have thirteen of their bets missing.
 *
 * LOOKED UP BY PUBLIC HANDLE. The internal author hash never travels to a
 * client, so the key for this endpoint is the Reddit username the bot itself
 * publishes. The hash is recomputed here from that handle, with a
 * case-insensitive fallback on the stored display name for the case where the
 * bot and the archive disagree about capitalisation.
 *
 * PAGINATED AT THE DATABASE. A prolific bettor can have hundreds of bets, and
 * the brief is explicit that the browser must not be handed the lot.
 */

export interface BanbetHistoryEntry {
  id: string;
  ticker: string;
  /** `bull` | `bear` -- the direction of the call. */
  side: string;
  entryPrice: number | null;
  targetPrice: number | null;
  /** Exact `|(target - entry) / entry| * 100`, as scoring uses it. */
  targetMovePct: number | null;
  /** The bot's own rounded Move column, for comparison with the exact figure. */
  reportedMovePct: number | null;
  durationSeconds: number | null;
  /** How coarse the duration is: the bot prints "14m", never "14m 22s". */
  durationPrecision: string | null;
  /** `won` | `lost` | `expired` | `awaiting_outcome` | `open`. */
  status: string;
  createdAt: string;
  /** TRUE when creation was derived from resolution minus reported duration. */
  createdAtEstimated: boolean;
  expiresAt: string;
  resolvedAt: string | null;
  yoloScore: number | null;
  scoringVersion: string | null;
  /** Why a resolved bet has no score, when it has none. */
  unscoredReason: string | null;
  permalink: string | null;
}

export interface BanbetUserStats {
  /** Sum of YBS over scored bets. Null when nothing could be scored. */
  totalYoloScore: number | null;
  capturedBanbets: number;
  wins: number;
  losses: number;
  expired: number;
  awaitingOutcome: number;
  open: number;
  /** Wins over DECIDED bets. Null when nothing has been decided. */
  capturedWinRate: number | null;
  /** Mean YBS across SCORED bets -- quality, not participation. */
  avgScore: number | null;
  /** Mean target move of WINNING bets, percent. */
  avgWinningMovePct: number | null;
  /** Mean duration of WINNING bets, seconds. */
  avgWinningDurationSeconds: number | null;
  highestScore: number | null;
  lowestScore: number | null;
  scoredBets: number;
  resolvedBets: number;
  /** Resolved bets with no score, which is not the same as a zero. */
  unscoredResolvedBets: number;
  scoringVersion: string;
}

export interface OfficialWsbRecord {
  wins: number;
  losses: number;
  winRatePct: number | null;
  /** When the bot last published this tally. */
  asOf: string;
  /**
   * Bets the bot counts that YOLOPulse never captured. Positive means our
   * record is incomplete, which is the normal case, not an error.
   */
  betsNotCaptured: number | null;
}

export interface BanbetUserHistory {
  handle: string;
  official: OfficialWsbRecord | null;
  captured: BanbetUserStats;
  entries: BanbetHistoryEntry[];
  page: number;
  pageSize: number;
  total: number;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const round2 = (v: number | null): number | null =>
  v === null ? null : Math.round(v * 100) / 100;

/**
 * Why a resolved bet carries no score. Mirrors the scorer's own refusals, so
 * the page can explain an N/A instead of leaving a gap the reader has to guess
 * at. Returns null when there is nothing to explain.
 */
function unscoredReasonFor(row: {
  status: string;
  scoreDelta: unknown;
  entryPrice: unknown;
  targetPrice: unknown;
  durationSeconds: number | null;
  targetMove: unknown;
}): string | null {
  if (row.scoreDelta !== null && row.scoreDelta !== undefined) return null;
  if (!["won", "lost", "expired"].includes(row.status)) return null;
  if (row.status === "expired") return "expired without a verdict";
  const entry = num(row.entryPrice);
  const target = num(row.targetPrice);
  if (entry === null || entry <= 0) return "entry price unavailable";
  if (target === null) return "target price unavailable";
  const move = num(row.targetMove);
  if (move !== null && move > 1_000) return "target beyond the plausibility ceiling";
  if (row.status === "won" && (row.durationSeconds ?? 0) <= 0) {
    return "the bot published no duration for this win";
  }
  return "not scoreable from the published record";
}

export async function readBanbetUserHistory(params: {
  handle: string;
  page?: number;
  pageSize?: number;
}): Promise<BanbetUserHistory | null> {
  const handle = params.handle.trim().replace(/^\/?u\//i, "");
  if (handle.length === 0 || handle.length > 40) return null;
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 25));

  // The hash is derived from the handle the caller gave, so no internal
  // identifier has to cross the wire in either direction. The display-name
  // fallback covers capitalisation drift between the bot and the archive.
  // WHO MAY BE LOOKED UP, AND BY WHAT. A Reddit username is a lookup key only
  // over records whose provenance permits usernames; anywhere else the public
  // key is the pseudonymous handle the board shows (`anon_` + 6 hex of the
  // hash), matched on the hash prefix. Otherwise typing a real name would
  // confirm that person's record while the board hides it.
  const pseudonym = PSEUDONYM.test(handle) ? handle.toLowerCase() : null;
  const usernameHash = hashAuthor(handle);
  // Shown AND counted: the drawer's totals are statistics, so a record whose
  // provenance is not permitted analytics is neither listed nor counted.
  const counted = new Set(analyticsEligibleProvenances());
  const shown = provenancesPermitting("metadata_only").filter((p) => counted.has(p));
  const named = shown.filter((p) => usernamesAllowedFor(p));
  const identity = {
    confirmation: "confirmed",
    isMock: false,
    provider: { in: shown },
    OR: pseudonym
      ? [{ usernameHash: { startsWith: pseudonym } }]
      : [
          { usernameHash, provider: { in: named } },
          { displayUsername: { equals: handle, mode: "insensitive" as const }, provider: { in: named } },
        ],
  };
  const identitySql = pseudonym
    ? Prisma.sql`provider = ANY(${shown}::text[]) AND left(username_hash, ${pseudonym.length}::int) = ${pseudonym}`
    : Prisma.sql`provider = ANY(${named}::text[]) AND (username_hash = ${usernameHash} OR lower(display_username) = lower(${handle}))`;

  const [total, rows, aggregates, officialRow] = await Promise.all([
    prisma.wsbBanbets.count({ where: identity }),
    prisma.wsbBanbets.findMany({
      where: identity,
      // Most recently settled first, with still-running bets at the top:
      // "what is this person doing now" before "what did they do in July".
      orderBy: [{ resolvedAt: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        ticker: true,
        side: true,
        status: true,
        entryPrice: true,
        targetPrice: true,
        targetMove: true,
        reportedMovePct: true,
        durationSeconds: true,
        durationPrecision: true,
        createdAt: true,
        createdAtEstimated: true,
        expiresAt: true,
        resolvedAt: true,
        scoreDelta: true,
        scoringVersion: true,
        sourceUrl: true,
        provider: true,
        usernameHash: true,
      },
    }),
    prisma.$queryRaw<
      {
        captured: bigint;
        wins: bigint;
        losses: bigint;
        expired: bigint;
        awaiting: bigint;
        open_bets: bigint;
        scored: bigint;
        resolved: bigint;
        total_score: number | null;
        avg_score: number | null;
        avg_win_move: number | null;
        avg_win_seconds: number | null;
        max_score: number | null;
        min_score: number | null;
      }[]
    >`
      SELECT count(*)                                                    AS captured,
             count(*) FILTER (WHERE status = 'won')                      AS wins,
             count(*) FILTER (WHERE status = 'lost')                     AS losses,
             count(*) FILTER (WHERE status = 'expired')                  AS expired,
             count(*) FILTER (WHERE status = 'awaiting_outcome')          AS awaiting,
             count(*) FILTER (WHERE status = 'open')                     AS open_bets,
             count(*) FILTER (WHERE score_delta IS NOT NULL)             AS scored,
             count(*) FILTER (WHERE status IN ('won','lost','expired'))  AS resolved,
             sum(score_delta)                                            AS total_score,
             avg(score_delta)                                            AS avg_score,
             avg(target_move) FILTER (WHERE status = 'won')              AS avg_win_move,
             avg(duration_seconds) FILTER (WHERE status = 'won')         AS avg_win_seconds,
             max(score_delta)                                            AS max_score,
             min(score_delta)                                            AS min_score
        FROM wsb_banbets
       WHERE confirmation = 'confirmed'
         AND is_mock = false
         AND ${identitySql}`,
    // THE BOT'S OWN TALLY, newest first. A snapshot, never a sum: adding these
    // up across outcome messages would invent hundreds of bets.
    prisma.wsbBanbets.findFirst({
      where: { ...identity, botRecordUpdatedAt: { not: null } },
      orderBy: { botRecordUpdatedAt: "desc" },
      select: {
        botReportedWins: true,
        botReportedLosses: true,
        botReportedWinRate: true,
        botRecordUpdatedAt: true,
        displayUsername: true,
        provider: true,
        usernameHash: true,
      },
    }),
  ]);

  if (total === 0) return null;

  const a = aggregates[0];
  const wins = Number(a?.wins ?? 0);
  const losses = Number(a?.losses ?? 0);
  const decided = wins + losses;
  const scored = Number(a?.scored ?? 0);
  const resolved = Number(a?.resolved ?? 0);

  const captured: BanbetUserStats = {
    // NULL, NOT ZERO, when nothing could be scored: "unmeasured" and
    // "measured at zero" are different claims about a trader.
    totalYoloScore: scored > 0 ? round2(num(a?.total_score)) : null,
    capturedBanbets: Number(a?.captured ?? 0),
    wins,
    losses,
    expired: Number(a?.expired ?? 0),
    awaitingOutcome: Number(a?.awaiting ?? 0),
    open: Number(a?.open_bets ?? 0),
    // Expiries are excluded from the denominator: the bot never called them
    // either way, so counting them below the line invents defeats.
    capturedWinRate: decided > 0 ? Math.round((wins / decided) * 1000) / 10 : null,
    avgScore: scored > 0 ? round2(num(a?.avg_score)) : null,
    avgWinningMovePct: round2(num(a?.avg_win_move)),
    avgWinningDurationSeconds: (() => {
      const v = num(a?.avg_win_seconds);
      return v === null ? null : Math.round(v);
    })(),
    highestScore: round2(num(a?.max_score)),
    lowestScore: round2(num(a?.min_score)),
    scoredBets: scored,
    resolvedBets: resolved,
    // REPORTED, NOT HIDDEN. These bets keep their official outcome and stay in
    // the win/loss counts; only their score is unavailable.
    unscoredResolvedBets: Math.max(0, resolved - scored),
    scoringVersion: String(SCORE_VERSION),
  };

  const official: OfficialWsbRecord | null =
    officialRow?.botRecordUpdatedAt &&
    officialRow.botReportedWins !== null &&
    officialRow.botReportedLosses !== null
      ? {
          wins: officialRow.botReportedWins,
          losses: officialRow.botReportedLosses,
          winRatePct: num(officialRow.botReportedWinRate),
          asOf: officialRow.botRecordUpdatedAt.toISOString(),
          betsNotCaptured: Math.max(
            0,
            officialRow.botReportedWins + officialRow.botReportedLosses - decided,
          ),
        }
      : null;

  const entries: BanbetHistoryEntry[] = rows.map((row) => ({
    id: row.id,
    ticker: row.ticker,
    side: row.side,
    entryPrice: num(row.entryPrice),
    targetPrice: num(row.targetPrice),
    targetMovePct: round2(num(row.targetMove)),
    reportedMovePct: num(row.reportedMovePct),
    durationSeconds: row.durationSeconds,
    durationPrecision: row.durationPrecision,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    createdAtEstimated: row.createdAtEstimated,
    expiresAt: row.expiresAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    yoloScore: round2(num(row.scoreDelta)),
    scoringVersion: row.scoringVersion,
    unscoredReason: unscoredReasonFor(row),
    permalink: safeRedditLink(row.sourceUrl),
  }));

  // The real name only when every record shown permits it; else the pseudonym.
  const showName = rows.length > 0 && usernamesAllowedFor(rows.map((r) => r.provider)) &&
    (!officialRow || usernamesAllowedFor(officialRow.provider));
  const pseudonymous = toAuthorHandle(officialRow?.usernameHash ?? rows[0]?.usernameHash ?? null);

  return {
    // The handle as the record spells it, not as the caller typed it.
    handle: showName ? (officialRow?.displayUsername?.trim() || handle) : pseudonymous,
    official,
    captured,
    entries,
    page,
    pageSize,
    total,
  };
}
