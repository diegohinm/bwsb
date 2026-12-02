import { readFileSync } from "node:fs";

import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { ingestBanbetsFromBot } from "../services/arena/banbetIngest.service.js";
import { formatScore } from "../services/arena/banbetScore.service.js";

/**
 * END-TO-END VERIFICATION, against whatever DATABASE_URL points at.
 *
 * REFUSES TO RUN unless the target is recognisably a test database, because
 * everything below writes. The guard is the point: the live database is one
 * environment variable away and this script seeds rows.
 *
 *   DATABASE_URL=$TEST_DATABASE_URL npx tsx src/scripts/verifyBanbetPipeline.ts fixtures.json
 *
 * What it proves, in order:
 *   1. real bot messages seed into social_comments
 *   2. ingestion turns them into scored banbets
 *   3. running it AGAIN changes nothing — no duplicates, no reopened bets,
 *      no double scoring
 */

const TEST_HOST_MARKER = "ybqlinfmvhqlebrtytje";

function assertTestDatabase(): void {
  const url = process.env.DATABASE_URL ?? "";
  const host = /@([^/:]+)/.exec(url)?.[1] ?? "";
  if (!host.includes(TEST_HOST_MARKER)) {
    throw new Error(
      `refusing to run: ${host} is not the known test database. ` +
        `This script WRITES. Set DATABASE_URL to TEST_DATABASE_URL.`,
    );
  }
  console.log(`target: ${host} (verified test database)\n`);
}

interface Snapshot {
  rows: number;
  scoreSum: number;
  byStatus: Record<string, number>;
  ids: string[];
}

async function snapshot(): Promise<Snapshot> {
  const bets = await prisma.wsbBanbets.findMany({
    orderBy: { externalId: "asc" },
    select: { externalId: true, status: true, scoreDelta: true },
  });
  const byStatus: Record<string, number> = {};
  let scoreSum = 0;
  for (const b of bets) {
    byStatus[b.status] = (byStatus[b.status] ?? 0) + 1;
    scoreSum += b.scoreDelta === null ? 0 : Number(b.scoreDelta);
  }
  return {
    rows: bets.length,
    scoreSum,
    byStatus,
    ids: bets.map((b) => b.externalId ?? ""),
  };
}

async function main(): Promise<void> {
  assertTestDatabase();

  const fixturePath = process.argv[2];
  if (!fixturePath) throw new Error("usage: verifyBanbetPipeline.ts <fixtures.json>");

  // ── 1. Seed the real messages ───────────────────────────────────────────
  const rows = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, unknown>[];
  let seeded = 0;
  for (const raw of rows) {
    const data = {
      ...raw,
      postedAt: raw.postedAt ? new Date(raw.postedAt as string) : null,
      fetchedAt: raw.fetchedAt ? new Date(raw.fetchedAt as string) : new Date(),
      confidence: raw.confidence === null ? null : Number(raw.confidence),
    } as never;
    await prisma.socialComments.upsert({
      where: { externalId: String(raw.externalId) },
      create: data,
      update: data,
    });
    seeded += 1;
  }
  console.log(`seeded ${seeded} real comments into social_comments\n`);

  // ── 2. First ingestion ──────────────────────────────────────────────────
  console.log("── RUN 1 ────────────────────────────────────────────────");
  const first = await ingestBanbetsFromBot({ limit: 500 });
  console.log(
    `  confirmations parsed      ${first.createdMessagesParsed}\n` +
      `  outcomes parsed           ${first.resultMessagesParsed}\n` +
      `  new confirmed banbets     ${first.newConfirmedBanbets}\n` +
      `  historical recovered      ${first.historicalBanbetsRecovered}\n` +
      `  resolved won/lost/expired ${first.resolvedWon}/${first.resolvedLost}/${first.resolvedExpired}\n` +
      `  scores calculated         ${first.scoresCalculated}\n` +
      `  scores unavailable        ${first.scoresUnavailable}\n` +
      `  unmatched / ambiguous     ${first.unmatchedResults} / ${first.ambiguousResults}\n` +
      `  duplicates                ${first.duplicateMessages}\n` +
      `  parse failures            ${first.parseFailures}\n` +
      `  database errors           ${first.databaseErrors}`,
  );

  const afterFirst = await snapshot();

  // ── 3. What actually landed ─────────────────────────────────────────────
  console.log("\n── STORED BANBETS ───────────────────────────────────────");
  const stored = await prisma.wsbBanbets.findMany({
    orderBy: { resolvedAt: "desc" },
    select: {
      displayUsername: true,
      ticker: true,
      side: true,
      status: true,
      entryPrice: true,
      targetPrice: true,
      targetMove: true,
      reportedMovePct: true,
      durationSeconds: true,
      durationPrecision: true,
      scoreDelta: true,
      scoringVersion: true,
      createdAtEstimated: true,
      botReportedWins: true,
      botReportedLosses: true,
      confirmation: true,
    },
  });
  for (const b of stored) {
    const ybs = b.scoreDelta === null ? "N/A" : formatScore(Number(b.scoreDelta));
    const official =
      b.botReportedWins === null ? "-" : `${b.botReportedWins}W-${b.botReportedLosses}L`;
    console.log(
      `  ${String(b.displayUsername ?? "(unidentified)").padEnd(22)} ` +
        `${b.ticker.padEnd(5)} ${b.side.padEnd(4)} ${b.status.padEnd(16)} ` +
        `$${Number(b.entryPrice)}→$${Number(b.targetPrice)} ` +
        `move=${b.targetMove === null ? "-" : Number(b.targetMove).toFixed(4)}% ` +
        `(bot ${b.reportedMovePct === null ? "-" : Number(b.reportedMovePct)}%) ` +
        `t=${b.durationSeconds ?? "-"}s/${b.durationPrecision ?? "-"} ` +
        `YBS=${ybs} v=${b.scoringVersion ?? "-"} ` +
        `est=${b.createdAtEstimated ? "Y" : "n"} official=${official}`,
    );
  }

  // ── 4. Idempotency ──────────────────────────────────────────────────────
  console.log("\n── RUN 2 (same input, nothing should change) ────────────");
  const second = await ingestBanbetsFromBot({ limit: 500 });
  console.log(
    `  new confirmed banbets     ${second.newConfirmedBanbets}   (must be 0)\n` +
      `  historical recovered      ${second.historicalBanbetsRecovered}   (must be 0)\n` +
      `  duplicates detected       ${second.duplicateMessages}\n` +
      `  resolved won/lost         ${second.resolvedWon}/${second.resolvedLost}   (must be 0/0)\n` +
      `  database errors           ${second.databaseErrors}`,
  );

  const afterSecond = await snapshot();

  console.log("\n── VERDICT ──────────────────────────────────────────────");
  const checks: [string, boolean, string][] = [
    ["row count unchanged", afterFirst.rows === afterSecond.rows, `${afterFirst.rows} vs ${afterSecond.rows}`],
    [
      "score total unchanged (no double scoring)",
      Math.abs(afterFirst.scoreSum - afterSecond.scoreSum) < 1e-9,
      `${formatScore(afterFirst.scoreSum)} vs ${formatScore(afterSecond.scoreSum)}`,
    ],
    [
      "no resolved bet reopened",
      JSON.stringify(afterFirst.byStatus) === JSON.stringify(afterSecond.byStatus),
      `${JSON.stringify(afterFirst.byStatus)} vs ${JSON.stringify(afterSecond.byStatus)}`,
    ],
    ["second run created nothing", second.newConfirmedBanbets === 0 && second.historicalBanbetsRecovered === 0, ""],
    ["second run re-resolved nothing", second.resolvedWon === 0 && second.resolvedLost === 0, ""],
    ["no database errors", first.databaseErrors === 0 && second.databaseErrors === 0, ""],
    ["no parse failures", first.parseFailures === 0, ""],
  ];
  let failed = 0;
  for (const [name, ok, detail] of checks) {
    if (!ok) failed += 1;
    console.log(`  ${ok ? "OK   " : "FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
  }
  console.log(`\n${failed === 0 ? "ALL CHECKS PASSED" : `${failed} CHECKS FAILED`}`);
  if (failed > 0) process.exitCode = 1;
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
