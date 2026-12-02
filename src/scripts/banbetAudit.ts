import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { MAX_TARGET_MOVE_PCT, SCORE_VERSION } from "../services/arena/banbetScore.config.js";
import { targetMovePercent } from "../services/arena/banbetScore.service.js";
import { parseBanbetResult } from "../services/wsb/banbetBotParser.service.js";
import {
  isUnresolvedBettor,
  LEGACY_UNKNOWN_BETTOR,
  UNRESOLVED_BETTOR_PREFIX,
} from "../services/wsb/banbetParentRecovery.service.js";

/**
 * READ-ONLY BANBET AUDIT.
 *
 * Three questions the first implementation left open, each answered with
 * evidence rather than inference:
 *
 *   1. WHY IS EACH awaiting_outcome BET UNRESOLVED? Not "probably a loss" --
 *      every one classified by what the record can actually support.
 *   2. WHY DO SOME RESOLVED BETS CARRY NO SCORE? Classified per row, with the
 *      official outcome shown to be intact in every case.
 *   3. WHAT DID THE PLAUSIBILITY CEILING ACTUALLY EXCLUDE, and would the board
 *      look different without it?
 *
 * WRITES NOTHING. No status is guessed at, no market price is consulted, and
 * nothing is reclassified as a loss for want of a verdict.
 *
 *   npx tsx src/scripts/banbetAudit.ts
 */

const n = (v: unknown): number => Number(v ?? 0);
const pad = (v: unknown, w: number): string => String(v).padStart(w);

function heading(text: string): void {
  console.log(`\n── ${text} ${"─".repeat(Math.max(0, 70 - text.length))}`);
}

/** The reasons an awaiting bet can be stuck, in order of how much they explain. */
type AwaitingReason =
  | "outcome not yet due"
  | "outcome parsed but not matched"
  | "outcome ambiguous"
  | "outcome not collected (coverage gap)"
  | "bettor identity missing"
  | "no outcome published by the bot";

async function auditAwaiting(): Promise<void> {
  heading("AWAITING_OUTCOME — why each bet is unresolved");

  const awaiting = await prisma.wsbBanbets.findMany({
    where: { confirmation: "confirmed", isMock: false, status: "awaiting_outcome" },
    select: {
      id: true,
      ticker: true,
      side: true,
      entryPrice: true,
      targetPrice: true,
      usernameHash: true,
      displayUsername: true,
      createdAt: true,
      expiresAt: true,
      botReplyCommentId: true,
    },
  });
  console.log(`  ${awaiting.length} bets awaiting the bot's verdict`);
  if (awaiting.length === 0) return;

  // Every parsed outcome message that settled NOTHING. These are the candidate
  // explanations for a stuck bet: the verdict exists, it simply never landed.
  const matched = new Set(
    (
      await prisma.wsbBanbets.findMany({
        where: { outcomeCommentId: { not: null } },
        select: { outcomeCommentId: true },
      })
    )
      .map((r) => r.outcomeCommentId)
      .filter((v): v is string => v !== null),
  );

  const outcomeBodies = await prisma.socialComments.findMany({
    where: {
      body: { contains: "BanBet" },
      OR: [
        { body: { contains: "Won" } },
        { body: { contains: "Lost" } },
        { body: { contains: "Expired" } },
      ],
    },
    select: { externalId: true, body: true, postedAt: true },
  });

  /** Unmatched verdicts, indexed by the terms a bet is identified on. */
  const unmatched = new Map<string, { id: string; username: string; at: Date | null }[]>();
  let unmatchedCount = 0;
  for (const row of outcomeBodies) {
    if (matched.has(row.externalId)) continue;
    const parsed = parseBanbetResult(row.body ?? "");
    if (!parsed) continue;
    unmatchedCount += 1;
    const key = `${parsed.ticker}|${parsed.entryPrice}|${parsed.targetPrice}|${parsed.side}`;
    const list = unmatched.get(key) ?? [];
    list.push({ id: row.externalId, username: parsed.username, at: row.postedAt });
    unmatched.set(key, list);
  }
  console.log(`  ${unmatchedCount} parsed verdicts in the corpus settled nothing`);

  // The holes in the collected corpus. A bet whose verdict would have been
  // published inside one of these was never downloaded -- a coverage problem,
  // not a matching problem, and the distinction decides what to do about it.
  const gaps = await prisma.$queryRaw<{ gap_start: Date; gap_end: Date }[]>`
    WITH ordered AS (
      SELECT posted_at, lag(posted_at) OVER (ORDER BY posted_at) AS prev
        FROM social_comments
       WHERE body ILIKE '%banbet%'
    )
    SELECT prev AS gap_start, posted_at AS gap_end
      FROM ordered
     WHERE prev IS NOT NULL AND posted_at - prev > interval '1 day'`;
  const corpus = await prisma.$queryRaw<{ oldest: Date | null; newest: Date | null }[]>`
    SELECT min(posted_at) AS oldest, max(posted_at) AS newest
      FROM social_comments WHERE body ILIKE '%banbet%'`;
  const newest = corpus[0]?.newest ?? null;

  const inGap = (at: Date): boolean => {
    if (newest && at.getTime() > newest.getTime()) return true;
    return gaps.some((g) => at >= g.gap_start && at <= g.gap_end);
  };

  const tally = new Map<AwaitingReason, number>();
  const examples = new Map<AwaitingReason, string[]>();
  const bump = (reason: AwaitingReason, line: string): void => {
    tally.set(reason, (tally.get(reason) ?? 0) + 1);
    const ex = examples.get(reason) ?? [];
    if (ex.length < 3) ex.push(line);
    examples.set(reason, ex);
  };

  const now = new Date();
  for (const bet of awaiting) {
    const key = `${bet.ticker}|${Number(bet.entryPrice)}|${Number(bet.targetPrice)}|${bet.side}`;
    const hits = unmatched.get(key) ?? [];
    const label =
      `${bet.ticker} ${bet.side} entry=${Number(bet.entryPrice)} target=${Number(bet.targetPrice)} ` +
      `expired=${bet.expiresAt.toISOString().slice(0, 10)}`;

    if (hits.length === 1) {
      bump("outcome parsed but not matched", `${label} -> verdict ${hits[0]!.id}`);
      continue;
    }
    if (hits.length > 1) {
      bump("outcome ambiguous", `${label} -> ${hits.length} candidate verdicts`);
      continue;
    }
    if (bet.expiresAt.getTime() > now.getTime()) {
      bump("outcome not yet due", label);
      continue;
    }
    // The verdict would have been published at or shortly after the deadline.
    if (inGap(bet.expiresAt)) {
      bump("outcome not collected (coverage gap)", label);
      continue;
    }
    if (isUnresolvedBettor(bet.usernameHash) && !bet.displayUsername) {
      // Identity alone does not stop a verdict landing -- the terms do that --
      // but it is worth separating, because these bets cannot be ranked even
      // once they resolve.
      bump("bettor identity missing", label);
      continue;
    }
    bump("no outcome published by the bot", label);
  }

  console.log("");
  for (const [reason, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${pad(count, 5)}  ${reason}`);
    for (const ex of examples.get(reason) ?? []) console.log(`           e.g. ${ex}`);
  }
  console.log(
    "\n  None of these is reclassified. An awaiting bet stays awaiting until the\n" +
      "  bot publishes a verdict; it is never scored, never counted as a loss, and\n" +
      "  never resolved from a market price.",
  );
}

async function auditTotals(): Promise<void> {
  heading("STATUS TOTALS — reconciling the confirmed count");
  const rows = await prisma.$queryRaw<{ status: string; rows: bigint }[]>`
    SELECT status, count(*) AS rows
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false
     GROUP BY status
     ORDER BY count(*) DESC`;
  let total = 0;
  for (const r of rows) {
    total += n(r.rows);
    console.log(`  ${r.status.padEnd(18)} ${pad(n(r.rows), 6)}`);
  }
  console.log(`  ${"TOTAL".padEnd(18)} ${pad(total, 6)}`);
  const won = n(rows.find((r) => r.status === "won")?.rows);
  const lost = n(rows.find((r) => r.status === "lost")?.rows);
  const awaiting = n(rows.find((r) => r.status === "awaiting_outcome")?.rows);
  const remainder = total - won - lost - awaiting;
  console.log(
    `\n  won + lost + awaiting = ${won + lost + awaiting}; the remaining ${remainder} ` +
      `${remainder === 1 ? "record is" : "records are"} accounted for above.`,
  );
}

async function auditUnscored(): Promise<void> {
  heading("RESOLVED BUT UNSCORED — one line per record, with the reason");

  const rows = await prisma.wsbBanbets.findMany({
    where: {
      confirmation: "confirmed",
      isMock: false,
      status: { in: ["won", "lost", "expired"] },
      scoreDelta: null,
    },
    orderBy: { resolvedAt: "desc" },
    select: {
      ticker: true,
      status: true,
      entryPrice: true,
      targetPrice: true,
      durationSeconds: true,
      displayUsername: true,
      resolvedAt: true,
      scoringVersion: true,
      externalId: true,
    },
  });

  const resolved = await prisma.wsbBanbets.count({
    where: {
      confirmation: "confirmed",
      isMock: false,
      status: { in: ["won", "lost", "expired"] },
    },
  });
  const scored = await prisma.wsbBanbets.count({
    where: { confirmation: "confirmed", isMock: false, scoreDelta: { not: null } },
  });
  console.log(`  resolved=${resolved}  scored=${scored}  unscored=${rows.length}`);
  console.log(
    "  These keep their official outcome and stay in the win/loss counts.\n" +
      "  Only the score is unavailable, and the API reports scoredBets separately\n" +
      "  from resolvedBets so the two are never confused.\n",
  );

  const tally = new Map<string, number>();
  for (const row of rows) {
    const move = targetMovePercent(
      row.entryPrice === null ? null : Number(row.entryPrice),
      row.targetPrice === null ? null : Number(row.targetPrice),
    );
    let reason: string;
    if (row.status === "expired") reason = "expired without a verdict (scores nothing by design)";
    else if (row.entryPrice === null) reason = "entry price missing";
    else if (row.targetPrice === null) reason = "target price missing";
    else if (move === null) reason = "entry or target not a usable price";
    else if (move > MAX_TARGET_MOVE_PCT) reason = "target beyond the plausibility ceiling";
    else if (row.status === "won" && (row.durationSeconds ?? 0) <= 0) {
      reason = "win with no published duration";
    } else reason = "other — needs a look";
    tally.set(reason, (tally.get(reason) ?? 0) + 1);

    console.log(
      `  ${row.ticker.padEnd(6)} ${row.status.padEnd(8)} ` +
        `entry=${row.entryPrice === null ? "-" : Number(row.entryPrice)} ` +
        `target=${row.targetPrice === null ? "-" : Number(row.targetPrice)} ` +
        `move=${move === null ? "-" : move.toFixed(2) + "%"} ` +
        `dur=${row.durationSeconds ?? "-"}s v${row.scoringVersion ?? "-"}  ${reason}`,
    );
  }
  console.log("");
  for (const [reason, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${pad(count, 4)}  ${reason}`);
  }
}

async function auditExtremeTargets(): Promise<void> {
  heading(`PLAUSIBILITY CEILING — what MAX_TARGET_MOVE_PCT=${MAX_TARGET_MOVE_PCT} excluded`);

  const rows = await prisma.wsbBanbets.findMany({
    where: { confirmation: "confirmed", isMock: false },
    select: {
      ticker: true,
      status: true,
      entryPrice: true,
      targetPrice: true,
      durationSeconds: true,
      displayUsername: true,
      scoreDelta: true,
    },
  });

  const excluded: {
    ticker: string;
    status: string;
    move: number;
    handle: string | null;
    wouldScore: number | null;
  }[] = [];
  let maxValidScore = -Infinity;
  let minValidScore = Infinity;
  let validTotal = 0;

  for (const row of rows) {
    const entry = row.entryPrice === null ? null : Number(row.entryPrice);
    const target = row.targetPrice === null ? null : Number(row.targetPrice);
    const move = targetMovePercent(entry, target);
    if (move !== null && move > MAX_TARGET_MOVE_PCT) {
      // WHAT IT WOULD HAVE SCORED, computed with the ceiling lifted, so the
      // cost of the rule is a number rather than an assertion.
      const uncapped =
        row.status === "lost"
          ? -10 * Math.pow(move, 0.8)
          : row.status === "won" && (row.durationSeconds ?? 0) > 0
            ? 10 *
              Math.pow(move, 0.8) *
              Math.pow(24 / Math.max((row.durationSeconds as number) / 3600, 1), 0.3)
            : null;
      excluded.push({
        ticker: row.ticker,
        status: row.status,
        move,
        handle: row.displayUsername,
        wouldScore: uncapped,
      });
      continue;
    }
    const s = row.scoreDelta === null ? null : Number(row.scoreDelta);
    if (s !== null) {
      validTotal += s;
      maxValidScore = Math.max(maxValidScore, s);
      minValidScore = Math.min(minValidScore, s);
    }
  }

  const wins = excluded.filter((e) => e.status === "won").length;
  const losses = excluded.filter((e) => e.status === "lost").length;
  const others = excluded.length - wins - losses;
  const affected = new Set(excluded.map((e) => e.handle).filter((h): h is string => h !== null));

  console.log(`  excluded banbets          ${excluded.length}`);
  console.log(`    of which won            ${wins}`);
  console.log(`    of which lost           ${losses}`);
  console.log(`    of which open/awaiting  ${others}`);
  console.log(`  users affected            ${affected.size}`);
  console.log(
    `  maximum VALID score       ${Number.isFinite(maxValidScore) ? maxValidScore.toFixed(2) : "-"}`,
  );
  console.log(
    `  minimum VALID score       ${Number.isFinite(minValidScore) ? minValidScore.toFixed(2) : "-"}`,
  );
  console.log(`  board total (valid only)  ${validTotal.toFixed(2)}`);

  if (excluded.length > 0) {
    const worst = excluded
      .filter((e) => e.wouldScore !== null)
      .sort((a, b) => (a.wouldScore ?? 0) - (b.wouldScore ?? 0));
    console.log("\n  each excluded record, and the score the ceiling withheld:");
    for (const e of excluded.sort((a, b) => b.move - a.move)) {
      console.log(
        `    ${e.ticker.padEnd(6)} ${e.status.padEnd(8)} move=${e.move.toExponential(3)}% ` +
          `would have scored ${e.wouldScore === null ? "n/a" : e.wouldScore.toExponential(3)}` +
          `  ${e.handle ?? "(unidentified)"}`,
      );
    }
    if (worst.length > 0) {
      console.log(
        `\n  RANKING IMPACT. The single worst excluded record would have scored ` +
          `${worst[0]!.wouldScore!.toExponential(3)}, against a legitimate board total of ` +
          `${validTotal.toFixed(2)}. One joke would therefore have been ` +
          `${Math.abs((worst[0]!.wouldScore ?? 0) / (validTotal || 1)).toExponential(2)} times ` +
          `the magnitude of every real bet combined.`,
      );
    }
  }

  // THE LOOPHOLE THE BRIEF ASKS ABOUT. If an absurd target scores nothing, a
  // user could in principle dodge a penalty by always betting absurdly. Whether
  // anyone DID is a question about the data, so it is answered from the data.
  heading("CEILING ABUSE CHECK — is anyone dodging penalties with absurd targets?");
  const abusers = new Map<string, { excluded: number; scored: number }>();
  for (const e of excluded) {
    const key = e.handle ?? "(unidentified)";
    const entry = abusers.get(key) ?? { excluded: 0, scored: 0 };
    entry.excluded += 1;
    abusers.set(key, entry);
  }
  for (const row of rows) {
    const key = row.displayUsername ?? "(unidentified)";
    const entry = abusers.get(key);
    if (entry && row.scoreDelta !== null) entry.scored += 1;
  }
  const suspicious = [...abusers.entries()]
    .filter(([, v]) => v.excluded > 1 || (v.excluded > 0 && v.scored === 0))
    .sort((a, b) => b[1].excluded - a[1].excluded);
  if (suspicious.length === 0) {
    console.log(
      "  Nobody has more than one excluded bet alongside at least one scored bet.\n" +
        "  No evidence of the ceiling being used to avoid a penalty.",
    );
  } else {
    for (const [handle, v] of suspicious) {
      console.log(`  ${handle.padEnd(28)} excluded=${v.excluded} scored=${v.scored}`);
    }
    console.log(
      "\n  Worth watching: an account whose bets are ALL excluded pays no penalty\n" +
        "  for being wrong. It also earns nothing and cannot be ranked, so it\n" +
        "  gains no standing -- but the asymmetry is real and is reported, not\n" +
        "  silently accepted.",
    );
  }
}

async function auditIdentity(): Promise<void> {
  heading("BETTOR IDENTITY");
  const rows = await prisma.$queryRaw<
    { bucket: string; rows: bigint; resolved: bigint }[]
  >`
    SELECT CASE
             WHEN username_hash = ${LEGACY_UNKNOWN_BETTOR} THEN 'legacy shared placeholder'
             WHEN left(username_hash, length(${UNRESOLVED_BETTOR_PREFIX})) = ${UNRESOLVED_BETTOR_PREFIX} THEN 'per-bet unresolved key'
             WHEN display_username IS NOT NULL THEN 'identified, handle known'
             ELSE 'identified by hash only'
           END                                                        AS bucket,
           count(*)                                                   AS rows,
           count(*) FILTER (WHERE status IN ('won','lost','expired'))  AS resolved
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false
     GROUP BY 1
     ORDER BY count(*) DESC`;
  for (const r of rows) {
    console.log(`  ${r.bucket.padEnd(28)} ${pad(n(r.rows), 6)}  (resolved ${n(r.resolved)})`);
  }
  const rankable = await prisma.$queryRaw<{ users: bigint }[]>`
    SELECT count(DISTINCT username_hash) AS users
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false
       AND status IN ('won','lost','expired')
       AND left(username_hash, 11) <> 'unresolved_'
       AND username_hash <> 'anon_unknown'`;
  console.log(`\n  distinct rankable traders: ${n(rankable[0]?.users)}`);
}

/**
 * THE GROUPING INVARIANT, checked rather than assumed.
 *
 * A user's bets group on `username_hash`. Phase 1 derives it from the parent
 * comment's author; phase 2 derives it from the handle the bot republishes. If
 * those two ever disagree -- a difference in capitalisation would do it -- one
 * trader becomes two rows on the leaderboard, each with half a record. This
 * recomputes the hash from every stored handle and compares.
 */
async function auditHashConsistency(): Promise<void> {
  heading("GROUPING INVARIANT — does hash(handle) match the stored hash?");
  const rows = await prisma.$queryRaw<
    { username_hash: string; display_username: string; rows: bigint }[]
  >`
    SELECT username_hash, display_username, count(*) AS rows
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false AND display_username IS NOT NULL
     GROUP BY 1, 2`;
  const { hashAuthor } = await import("../repositories/redditContent.repository.js");
  let ok = 0;
  const mismatches: string[] = [];
  for (const r of rows) {
    if (hashAuthor(r.display_username) === r.username_hash) ok += 1;
    else mismatches.push(`${r.display_username} (${n(r.rows)} bets)`);
  }
  console.log(`  consistent: ${ok} / ${rows.length} handle-hash pairs`);
  if (mismatches.length > 0) {
    console.log(`  MISMATCHED (these users would split into two rows):`);
    for (const m of mismatches.slice(0, 20)) console.log(`    ${m}`);
  } else {
    console.log("  No handle hashes to a different key than the one stored beside it.");
  }
}

async function main(): Promise<void> {
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  console.log(`target database host: ${host}`);
  console.log(`scoring version: ${SCORE_VERSION}`);

  await auditTotals();
  await auditIdentity();
  await auditHashConsistency();
  await auditAwaiting();
  await auditUnscored();
  await auditExtremeTargets();
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("audit failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
