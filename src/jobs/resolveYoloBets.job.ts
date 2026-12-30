import {processCommunity} from '../community/worker.js';
import { isMainModule, runJobAsScript } from "../lib/jobRunner.js";
import { resolveDueYoloBets } from "../services/arena/betResolution.service.js";

/**
 * WORKER JOB — settle the Arena.
 *
 * Two phases, both read-only against the outside world:
 *
 *   1. RESOLVE YOLOPULSE BETS against stored 1-minute candles and the coverage
 *      ledger. Touch, not close: a target reached intraday and given back by
 *      the bell still won. A miss is only scored when every regular-session
 *      minute of the window is verified; otherwise the bet stays pending.
 *   0. CONFIRM BANBETS from the WSB bot's own "BanBet Created/Won/Lost"
 *      messages, which are already in `social_comments`. A bare !banbet
 *      comment is a candidate; the bot's reply is what makes it a record.
 *   2. SCORE CONFIRMED BANBETS that resolved without a score, reconstructing
 *      the entry price and volatility from bars strictly BEFORE the call was
 *      made.
 *
 * Calls no provider. Everything comes from `market_candles`, which the
 * market-data worker fills, so the Arena cannot cost an upstream request no
 * matter how often it runs — and a gap in those bars leaves a bet unresolved
 * rather than resolving it wrongly.
 *
 * Idempotent by construction: phase 1 only touches `active` rows and phase 2
 * only rows with a NULL `scoring_version`, so a re-run after a crash neither
 * double-counts nor rescores settled history.
 */

export async function resolveYoloBetsJob() {
  // BANBETS ARE NOT THIS JOB'S BUSINESS ANY MORE. Collecting, confirming,
  // resolving and scoring them now lives in syncWsbBanbets, which runs on its
  // own cadence with its own checkpoint. Two jobs writing one lifecycle is the
  // bug this split removes.
  const resolved = await resolveDueYoloBets();

  await processCommunity();
  return {
    yoloBets: resolved,
    // Surfaced rather than swallowed: bets whose window has passed but whose
    // evidence is incomplete are a DATA gap, and a silent zero here would look
    // exactly like a quiet week. They stay active and unscored, by reason.
    pendingVerification: resolved.pendingVerification,
    pendingByReason: resolved.pendingByReason,
  };
}

// Manual run: npm run arena:resolve
if (isMainModule(import.meta.url)) {
  void runJobAsScript("resolveYoloBets", resolveYoloBetsJob);
}
