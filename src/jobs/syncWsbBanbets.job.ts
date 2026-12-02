import { env } from "../config/env.js";
import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
import { ingestBanbetsFromBot } from "../services/arena/banbetIngest.service.js";
import { syncBanbetBotComments } from "../services/wsb/banbetBotStream.service.js";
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
export async function syncWsbBanbets(): Promise<JobMetadata> {
  if (!env.WSB_BANBET_ENABLED) {
    return { status: "skipped", reason: "WSB_BANBET_ENABLED=false" };
  }

  // One page per tick. A backlog drains over successive ticks instead of
  // turning a routine job into an unbounded crawl.
  const stream = await syncBanbetBotComments({ maxPages: 1 });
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
  const bettors = await recoverBanbetBettors({ limit: 50, batchSize: 50 });

  const quiet =
    stream.newComments === 0 &&
    ingest.newConfirmedBanbets === 0 &&
    ingest.historicalBanbetsRecovered === 0 &&
    reconcile.resolvedWon + reconcile.resolvedLost + reconcile.resolvedExpired === 0 &&
    bettors.resolvedFromArchive + bettors.resolvedFromDatabase === 0 &&
    ingest.resolvedWon + ingest.resolvedLost + ingest.resolvedExpired === 0;

  return {
    // "Nothing new" is reported distinctly from "something went wrong", so a
    // quiet hour does not read like a broken pipeline.
    ...(quiet && stream.errors.length === 0 && ingest.databaseErrors === 0
      ? { status: "success_without_change" as const }
      : {}),

    // ── collection ──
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
