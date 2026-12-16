import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { SCORE_VERSION } from "./banbetScore.config.js";

/**
 * IS THE DATA BEHIND THIS BOARD ACTUALLY UP TO DATE?
 *
 * WHY A PAGE NEEDS THIS. An empty leaderboard has at least five causes and
 * they call for completely different reactions: nobody resolved a bet this
 * week; the history was never downloaded; the worker stopped; the request
 * failed; it is still loading. Rendering all five as "0" tells the reader the
 * one thing that might be false -- that the number is a measurement.
 *
 * The first implementation of this pipeline reported "coverage 2026-06-12
 * through 2026-12-01" from the oldest and newest stored comment, while holding
 * NOTHING between 2026-08-06 and 2026-11-27. This service exists so that gap
 * is visible on the page rather than discoverable by writing a script.
 *
 * CHEAP BY DESIGN. Four small aggregates and two checkpoint reads, so the
 * leaderboard endpoint can include it on every request.
 */

export type BackfillStatus = "complete" | "incomplete" | "unknown";
export type IngestionStatus = "current" | "delayed" | "stalled" | "unknown";

export interface BanbetCoverage {
  /** Oldest collected bot message. */
  coverageStart: string | null;
  /** Newest collected bot message. */
  coverageEnd: string | null;
  /**
   * `incomplete` when the archive walk has not reached the present, which
   * means older bets exist upstream that this board has never seen.
   */
  historicalBackfillStatus: BackfillStatus;
  /** How far the archive walk has got. Null before it has ever run. */
  backfillPositionAt: string | null;
  /** Days inside the recent window that hold no bot message at all. */
  missingRecentDays: number;
  recentWindowDays: number;
  /** Longest hole in the collected corpus, in days. */
  largestGapDays: number | null;
  lastSuccessfulBotSyncAt: string | null;
  lastSuccessfulProcessingAt: string | null;
  /** Newest verdict on record -- the freshest thing the board can show. */
  latestAvailableOutcomeAt: string | null;
  ingestionStatus: IngestionStatus;
  confirmedBanbets: number;
  resolvedBanbets: number;
  scoredBanbets: number;
  awaitingOutcome: number;
  /** Bets whose bettor could not be identified, so they cannot be ranked. */
  unidentifiedBettors: number;
  scoringVersion: string;
  updatedAt: string;
}

const ARCTIC_SHIFT = "arctic_shift";
const RECENT_WINDOW_DAYS = 35;

async function cursorFor(contentType: string) {
  return prisma.redditIngestionCursor.findFirst({
    where: {
      provider: ARCTIC_SHIFT,
      subreddit: env.WSB_BANBET_SUBREDDIT,
      contentType,
      threadId: "",
    },
    select: { lastCreatedAt: true, lastSuccessfulSyncAt: true },
  });
}

function delayedAfterSeconds() {
  return Math.max(10 * env.WSB_BANBET_REFRESH_SECONDS, 30 * 60);
}

export async function banbetSync() {
  const cursor = await cursorFor("BANBET_BOT");
  return { syncedAt: cursor?.lastSuccessfulSyncAt ?? null, staleAfterSeconds: delayedAfterSeconds() };
}

export async function readBanbetCoverage(now: Date = new Date()): Promise<BanbetCoverage> {
  const [corpus, counts, botCursor, ingestCursor] = await Promise.all([
    prisma.$queryRaw<
      { oldest: Date | null; newest: Date | null; recent_days: bigint; largest_gap: number | null }[]
    >`
      WITH msgs AS (
        SELECT posted_at FROM social_comments WHERE body ILIKE '%banbet%'
      ),
      gaps AS (
        SELECT EXTRACT(EPOCH FROM (posted_at - lag(posted_at) OVER (ORDER BY posted_at))) / 86400
                 AS gap_days
          FROM msgs
      )
      SELECT (SELECT min(posted_at) FROM msgs)                         AS oldest,
             (SELECT max(posted_at) FROM msgs)                         AS newest,
             (SELECT count(DISTINCT date_trunc('day', posted_at))
                FROM msgs
               WHERE posted_at >= ${new Date(
                 now.getTime() - RECENT_WINDOW_DAYS * 86_400_000,
               )})                                                     AS recent_days,
             (SELECT max(gap_days) FROM gaps)                          AS largest_gap`,
    prisma.$queryRaw<
      {
        confirmed: bigint;
        resolved: bigint;
        scored: bigint;
        awaiting: bigint;
        unidentified: bigint;
        latest_outcome: Date | null;
      }[]
    >`
      SELECT count(*)                                                    AS confirmed,
             count(*) FILTER (WHERE status IN ('won','lost','expired'))  AS resolved,
             count(*) FILTER (WHERE score_delta IS NOT NULL)             AS scored,
             count(*) FILTER (WHERE status = 'awaiting_outcome')          AS awaiting,
             count(*) FILTER (WHERE left(username_hash, 11) = 'unresolved_'
                                 OR username_hash = 'anon_unknown')      AS unidentified,
             max(resolved_at)                                            AS latest_outcome
        FROM wsb_banbets
       WHERE confirmation = 'confirmed' AND is_mock = false`,
    cursorFor("BANBET_BOT"),
    cursorFor("BANBET_INGEST"),
  ]);

  const c = corpus[0];
  const k = counts[0];
  const backfillPosition = botCursor?.lastCreatedAt ?? null;

  /**
   * THE BACKFILL IS COMPLETE WHEN THE WALK HAS REACHED THE PRESENT, not when
   * it has written some rows. The checkpoint is the walk's position: while it
   * sits months in the past, every bet between there and now is upstream and
   * unseen, and reporting the board as a complete picture would be false.
   *
   * Two days of slack, because the bot posts in bursts and a quiet weekend is
   * not an incomplete archive.
   */
  const historicalBackfillStatus: BackfillStatus =
    backfillPosition === null
      ? "unknown"
      : now.getTime() - backfillPosition.getTime() > 2 * 86_400_000
        ? "incomplete"
        : "complete";

  /**
   * INGESTION HEALTH is about the worker, not the data. `delayed` is a worker
   * that has not succeeded in several of its own intervals; `stalled` is one
   * that has not succeeded in a day. Neither is inferred from an empty board.
   */
  const lastSync = botCursor?.lastSuccessfulSyncAt ?? null;
  const sinceSyncMs = lastSync === null ? null : now.getTime() - lastSync.getTime();
  const ingestionStatus: IngestionStatus =
    sinceSyncMs === null
      ? "unknown"
      : sinceSyncMs > 86_400_000
        ? "stalled"
        : sinceSyncMs > delayedAfterSeconds() * 1000
          ? "delayed"
          : "current";

  const recentDaysWithData = Number(c?.recent_days ?? 0);

  return {
    coverageStart: c?.oldest?.toISOString() ?? null,
    coverageEnd: c?.newest?.toISOString() ?? null,
    historicalBackfillStatus,
    backfillPositionAt: backfillPosition?.toISOString() ?? null,
    missingRecentDays: Math.max(0, RECENT_WINDOW_DAYS - recentDaysWithData),
    recentWindowDays: RECENT_WINDOW_DAYS,
    largestGapDays:
      c?.largest_gap === null || c?.largest_gap === undefined
        ? null
        : Math.round(Number(c.largest_gap) * 10) / 10,
    lastSuccessfulBotSyncAt: lastSync?.toISOString() ?? null,
    lastSuccessfulProcessingAt: ingestCursor?.lastSuccessfulSyncAt?.toISOString() ?? null,
    latestAvailableOutcomeAt: k?.latest_outcome?.toISOString() ?? null,
    ingestionStatus,
    confirmedBanbets: Number(k?.confirmed ?? 0),
    resolvedBanbets: Number(k?.resolved ?? 0),
    scoredBanbets: Number(k?.scored ?? 0),
    awaitingOutcome: Number(k?.awaiting ?? 0),
    unidentifiedBettors: Number(k?.unidentified ?? 0),
    scoringVersion: String(SCORE_VERSION),
    updatedAt: now.toISOString(),
  };
}
