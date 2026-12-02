import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { readYoloLeaderboard } from "../services/arena/yoloLeaderboard.service.js";
import { YOLO_PERIODS } from "../services/arena/yoloPeriods.js";

/**
 * Read the banbet leaderboard the API serves, for every period. Read-only.
 *
 *   npx tsx src/scripts/checkBanbetLeaderboard.ts
 */
async function main(): Promise<void> {
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  console.log(`target: ${host}\n`);

  for (const period of YOLO_PERIODS) {
    const board = await readYoloLeaderboard({ type: "banbet", period, pageSize: 5 });
    console.log(
      `── ${period.toUpperCase()} — ${board.rows.length} of ${board.meta.total} users`,
    );
    console.log(
      `   window ${board.meta.periodStart?.slice(0, 10) ?? "all time"} .. ` +
        `${board.meta.periodEnd.slice(0, 10)}  (${board.meta.periodLabel})  ` +
        `scoring v${board.meta.scoringVersion ?? "-"}`,
    );
    if (board.rows.length === 0) console.log("   (nobody ranked in this window)");
    for (const r of board.rows) {
      console.log(
        `   #${String(r.rank ?? "prov").padEnd(5)} ${r.handle.padEnd(24)} ` +
          `YBS=${String(r.yoloScore ?? "N/A").padStart(9)} ` +
          `W/L=${r.wins}/${r.losses}${r.expired ? `+${r.expired}e` : ""} ` +
          `rate=${r.winRate === null ? "—" : r.winRate + "%"} ` +
          `avgMove=${r.avgTargetMovePct ?? "—"}% ` +
          `avgWin=${r.avgWinningDurationSeconds === null ? "—" : Math.round(r.avgWinningDurationSeconds / 3600) + "h"} ` +
          `avgScore=${r.avgScore ?? "—"} ` +
          `scored=${r.scoredBets}`,
      );
    }
    console.log();
  }

  // The cross-check the bot hands us for free: its own published tally.
  const sample = await prisma.wsbBanbets.findFirst({
    where: { botReportedWins: { not: null } },
    orderBy: { resolvedAt: "desc" },
    select: {
      displayUsername: true,
      botReportedWins: true,
      botReportedLosses: true,
      botReportedWinRate: true,
      usernameHash: true,
    },
  });
  if (sample) {
    const captured = await prisma.wsbBanbets.groupBy({
      by: ["status"],
      where: { usernameHash: sample.usernameHash, confirmation: "confirmed" },
      _count: true,
    });
    console.log("── OFFICIAL WSB RECORD vs YOLOPULSE CAPTURED ────────────");
    console.log(`   ${sample.displayUsername}`);
    console.log(
      `   official (bot's own tally): ${sample.botReportedWins}W - ${sample.botReportedLosses}L ` +
        `(${sample.botReportedWinRate}%)`,
    );
    console.log(
      `   captured by YOLOPulse:      ` +
        captured.map((c) => `${c._count} ${c.status}`).join(", "),
    );
    console.log(
      "   A gap is EXPECTED and is not an error: it is the share of this user's\n" +
        "   history the archive actually holds. The missing bets are not invented.",
    );
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
