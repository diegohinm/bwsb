import { env } from "../config/env.js";
import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
import { ingestBanbetsFromBot } from "../services/arena/banbetIngest.service.js";
import {
  botStreamNotRun,
  planBotCollection,
  syncBanbetBotComments,
} from "../services/wsb/banbetBotStream.service.js";
import { recoverBanbetBettors } from "../services/wsb/banbetParentRecovery.service.js";

/**
 * WORKER JOB — the official WSB banbet pipeline, end to end.
 *
 *   1. COLLECT  one paced request to the free archive for the bot's own new
 *               comments, from a checkpoint of its own.
 *   2. INGEST   turn the stored messages into confirmed banbets, resolve them
 *               from the bot's verdicts, and score each one.
 *   3. RECONCILE re-examine verdicts that have never settled anything, because
 *               a verdict read before its confirmation arrived is otherwise
 *               left behind the processing checkpoint for ever.
 *   4. ATTRIBUTE recover the bettor behind a handful of unattributed bets, one
 *               batched request at a time.
 *
 * FOUR STEPS, ONE JOB, because they are useless apart: collecting without
 * ingesting fills a table nobody reads, ingesting without collecting can only
 * ever see what the general comment sync happened to catch, and a verdict that
 * never gets reconsidered leaves a resolvable bet unresolved for ever.
 *
 * THE PROVIDER MANAGER DECIDES WHO COLLECTS (see `routeBotCollection`). Steps 1
 * and 4 ask Arctic Shift only while its circuit on the comment stream is
 * CLOSED. While another provider serves the subreddit-wide comment feed, the
 * bot's messages arrive through that feed and step 2 reads them from the same
 * table: no extra request, paid or free, and the archive checkpoint is kept for
 * the archive's return. Steps 2 and 3 never call a provider.
 *
 * ITS COST IS AT MOST TWO FREE REQUESTS PER TICK. Arctic Shift is unmetered, the bot
 * posts a handful of comments a day, and `maxPages` is 1 here — a tick that
 * finds a full page leaves the rest for the next one rather than paging through
 * history on a sixty-second timer. Catching up on months is a BACKFILL, which
 * is a deliberate command. The second request is the batched parent-comment
 * lookup, which asks for fifty comments at once and only when there are
 * unattributed bets left to attribute.
 *
 * THE INGESTION IS NOT DUPLICATED ELSEWHERE. It used to run inside
 * resolveYoloBets, which also settles YOLOPulse-native bets on a quarter-hour
 * cadence; banbets now have their own loop and resolveYoloBets no longer
 * touches them, so no two jobs write the same lifecycle fields.
 */
/** An upstream HTML error page reduced to its status line, for the run log. */
function brief(message: string): string {
  return message.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * The run's status. A failed collection request or a failed write is an ERROR.
 *
 * It used to fall through to the default "success": the quiet case excluded
 * errors from `success_without_change`, so a run whose only request failed was
 * recorded as a plain success — a STRONGER claim than a quiet run. On
 * 2026-12-21 every tick logged `success` with `providerErrors: ["arctic shift
 * 530: <!doctype html>…"]`, newConfirmedBanbets 0, botCommentsFetched 0.
 * Pure — exported for tests.
 */
export function banbetRunVerdict(input: {
  quiet: boolean;
  collectionErrors: string[];
  databaseErrors: number;
}): { status: "success" | "success_without_change" } | { status: "error"; message: string } {
  const problems: string[] = [];
  if (input.collectionErrors.length > 0) {
    problems.push(
      `bot comment collection failed (${brief(input.collectionErrors[0])}); checkpoint not advanced`,
    );
  }
  if (input.databaseErrors > 0) problems.push(`${input.databaseErrors} database write error(s)`);
  if (problems.length > 0) {
    return { status: "error", message: `WSB banbet sync: ${problems.join("; ")}.` };
  }
  return { status: input.quiet ? "success_without_change" : "success" };
}

export async function syncWsbBanbets(): Promise<JobMetadata> {
  if (!env.WSB_BANBET_ENABLED) {
    return { status: "skipped", reason: "WSB_BANBET_ENABLED=false" };
  }

  // One page per tick. A backlog drains over successive ticks instead of
  // turning a routine job into an unbounded crawl.
  const route = await planBotCollection();
  const archive = route.mode === "archive";
  const stream = archive ? await syncBanbetBotComments({ maxPages: 1 }) : await botStreamNotRun();
  const ingest = await ingestBanbetsFromBot({ limit: env.WSB_BANBET_FETCH_LIMIT * 5 });

  // RECONCILIATION, every tick, because it is free. It reads only verdicts that
  // settled nothing, which is normally an empty set; when a backfill has just
  // supplied the missing confirmations it is how those bets actually resolve.
  const reconcile = await ingestBanbetsFromBot({
    limit: env.WSB_BANBET_FETCH_LIMIT,
    reconcileUnmatched: true,
  });

  // ATTRIBUTION, bounded to one batched archive request per tick. Fifty bets a
  // minute clears a thousand-bet backlog inside half an hour without ever
  // looking like a crawl to the archive.
  const bettors = await recoverBanbetBettors({ limit: 50, batchSize: 50, archive });

  const quiet =
    stream.newComments === 0 &&
    ingest.newConfirmedBanbets === 0 &&
    ingest.historicalBanbetsRecovered === 0 &&
    reconcile.resolvedWon + reconcile.resolvedLost + reconcile.resolvedExpired === 0 &&
    bettors.resolvedFromArchive + bettors.resolvedFromDatabase === 0 &&
    ingest.resolvedWon + ingest.resolvedLost + ingest.resolvedExpired === 0;

  const verdict = banbetRunVerdict({
    quiet,
    collectionErrors: stream.errors,
    databaseErrors: ingest.databaseErrors + reconcile.databaseErrors,
  });
  if (verdict.status === "error") {
    // The work on STORED messages above is committed; what failed is named.
    const resolved =
      ingest.resolvedWon + ingest.resolvedLost + ingest.resolvedExpired +
      reconcile.resolvedWon + reconcile.resolvedLost + reconcile.resolvedExpired;
    throw new Error(
      `${verdict.message} Stored-message ingest still ran: ${ingest.newConfirmedBanbets} new ` +
        `confirmed, ${resolved} resolved; bot stream checkpoint ${stream.checkpointAfter ?? "unset"}.`,
    );
  }

  return {
    // "Nothing new" is reported distinctly from "something went wrong", so a
    // quiet hour does not read like a broken pipeline.
    status: verdict.status,

    // ── collection ──
    botCollection: route.mode,
    botCollectionProvider: route.provider,
    botCollectionReason: route.reason,
    providerRequests: stream.providerRequests,
    botCommentsFetched: stream.rowsReceived,
    botCommentsStored: stream.newComments,
    duplicateComments: stream.duplicateComments,
    streamCheckpointBefore: stream.checkpointBefore,
    streamCheckpointAfter: stream.checkpointAfter,
    reachedEndOfHistory: stream.reachedEnd,
    ...(stream.errors.length > 0 ? { providerErrors: stream.errors.slice(0, 3) } : {}),

    // ── ingestion ──
    botMessagesScanned: ingest.commentsScanned,
    invalidAuthorMessages: ingest.botIdentityRejected,
    confirmedMessages: ingest.createdMessagesParsed,
    outcomeMessages: ingest.resultMessagesParsed,
    statusMessages: ingest.statusMessagesDetected,
    rejectedCommands: ingest.errorMessagesDetected,
    parseFailures: ingest.parseFailures,
    nonProtocolMessages: ingest.nonProtocolMessages,
    invalidDeadlines: ingest.invalidDeadlines,
    missingPublishedAt: ingest.missingPublishedAt,
    newConfirmedBanbets: ingest.newConfirmedBanbets,
    existingConfirmedBanbets: ingest.existingConfirmedBanbets,
    historicalBanbetsRecovered: ingest.historicalBanbetsRecovered,
    mergedHistoricalRecords: ingest.mergedHistoricalRecords,
    resolvedWon: ingest.resolvedWon,
    resolvedLost: ingest.resolvedLost,
    resolvedExpired: ingest.resolvedExpired,
    movedToAwaitingOutcome: ingest.movedToAwaitingOutcome,
    scoresCalculated: ingest.scoresCalculated,
    scoresUnavailable: ingest.scoresUnavailable,
    duplicateMessages: ingest.duplicateMessages,
    unmatchedResults: ingest.unmatchedResults,
    ambiguousResults: ingest.ambiguousResults,
    matchedByIdentity: ingest.matchedByIdentity,
    matchedByTermsOnly: ingest.matchedByTermsOnly,
    identityConflictsRejected: ingest.identityConflictsRejected,
    databaseErrors: ingest.databaseErrors,
    ingestCheckpointBefore: ingest.checkpointBefore,
    ingestCheckpointAfter: ingest.checkpointAfter,
    ingestHasMore: ingest.hasMore,
    oldestProcessedCommentAt: ingest.oldestProcessedCommentAt,
    latestProcessedCommentAt: ingest.latestProcessedCommentAt,

    // ── reconciliation of verdicts the checkpoint has already passed ──
    reconcileExamined: reconcile.commentsScanned,
    reconcileResolved: reconcile.resolvedWon + reconcile.resolvedLost + reconcile.resolvedExpired,
    reconcileRecovered: reconcile.historicalBanbetsRecovered,
    reconcileStillUnmatched: reconcile.unmatchedResults,
    reconcileAmbiguous: reconcile.ambiguousResults,
    reconcileHasMore: reconcile.hasMore,

    // ── bettor attribution ──
    bettorCandidates: bettors.candidates,
    bettorsIdentifiedFromDatabase: bettors.resolvedFromDatabase,
    bettorsIdentifiedFromArchive: bettors.resolvedFromArchive,
    bettorParentsCached: bettors.parentCommentsStored,
    bettorsLeftUnresolved: bettors.markedUnresolved,
    bettorArchiveRequests: bettors.providerRequests,
    ...(bettors.errors.length > 0 ? { bettorErrors: bettors.errors.slice(0, 3) } : {}),
  };
}

// Manual run: npm run wsb:banbets:sync
if (isMainModule(import.meta.url)) {
  void runJobAsScript("syncWsbBanbets", syncWsbBanbets);
}
