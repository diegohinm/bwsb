import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { SCORE_VERSION } from "../services/arena/banbetScore.config.js";
import { calculateBanbetScore, formatScore } from "../services/arena/banbetScore.service.js";

/**
 * RECALCULATE YOLOPULSE BANBET SCORES.
 *
 *   npm run wsb:banbets:rescore -- --dry-run
 *   npm run wsb:banbets:rescore -- --version 1 --from 2026-09-01 --batch-size 200
 *
 * WHY THIS EXISTS. The score is a published number people will compare against
 * each other, so changing the formula has to be a deliberate, reviewable act
 * rather than something that happens quietly as rows are rewritten. Every
 * scored row carries the `scoringVersion` it was produced by; this command
 * brings a chosen set of rows up to the current one and reports exactly what
 * moved.
 *
 * REPRODUCIBLE BY CONSTRUCTION. Scoring is pure arithmetic over entry price,
 * target price and the bot's reported duration — all stored on the row. No
 * market data, no clock, no provider. Re-running with the same version is a
 * no-op, which is also how `--dry-run` can promise its numbers are the real
 * ones.
 *
 * TOUCHES NO EVIDENCE. Only the score columns are written. Prices, timestamps,
 * outcomes, comment ids and the bot's own record are left exactly as ingested.
 */

interface Args {
  dryRun: boolean;
  /** Rescore rows at this version (and unscored rows). Default: everything stale. */
  version?: number;
  from?: Date;
  to?: Date;
  batchSize: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, batchSize: 500 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--version" && value) {
      args.version = Number(value);
      i += 1;
    } else if (flag === "--from" && value) {
      args.from = new Date(value);
      i += 1;
    } else if (flag === "--to" && value) {
      args.to = new Date(value);
      i += 1;
    } else if (flag === "--batch-size" && value) {
      args.batchSize = Number(value);
      i += 1;
    } else if (flag?.startsWith("--")) throw new Error(`unknown flag ${flag}`);
  }
  if (args.from && Number.isNaN(args.from.getTime())) throw new Error("--from is not a date");
  if (args.to && Number.isNaN(args.to.getTime())) throw new Error("--to is not a date");
  if (!Number.isFinite(args.batchSize) || args.batchSize <= 0) {
    throw new Error("--batch-size must be positive");
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  console.log(`target: ${host}`);
  console.log(
    `mode:   ${args.dryRun ? "DRY RUN" : "WRITE"}  target version=${SCORE_VERSION}  ` +
      `batch=${args.batchSize}\n`,
  );

  // Only officially resolved banbets can carry a score. Anything open or
  // awaiting the bot's verdict has no outcome to price.
  const rows = await prisma.wsbBanbets.findMany({
    where: {
      confirmation: "confirmed",
      isMock: false,
      status: { in: ["won", "lost", "expired"] },
      // DEFAULT: only rows the CURRENT version has not examined. Without
      // this the batch filled with already-current rows and every pass
      // re-examined the same oldest page, so a corpus larger than one batch
      // could never be brought up to date.
      ...(args.version !== undefined
        ? { scoringVersion: String(args.version) }
        : {
            // NULL HAS TO BE SPELLED OUT. `NOT: { scoringVersion: "1" }`
            // compiles to `NOT (scoring_version = '1')`, which is NULL — and
            // therefore false — for a row that has never been scored. The rows
            // most in need of scoring were the ones the filter excluded.
            OR: [
              { scoringVersion: null },
              { NOT: { scoringVersion: String(SCORE_VERSION) } },
            ],
          }),
      ...(args.from || args.to
        ? {
            resolvedAt: {
              ...(args.from ? { gte: args.from } : {}),
              ...(args.to ? { lte: args.to } : {}),
            },
          }
        : {}),
    },
    orderBy: [{ resolvedAt: "asc" }, { id: "asc" }],
    take: args.batchSize,
    select: {
      id: true,
      ticker: true,
      status: true,
      entryPrice: true,
      targetPrice: true,
      durationSeconds: true,
      scoreDelta: true,
      scoringVersion: true,
    },
  });

  let changed = 0;
  let unchanged = 0;
  let nowUnscorable = 0;
  let newlyScored = 0;
  let before = 0;
  let after = 0;

  for (const row of rows) {
    const scored = calculateBanbetScore({
      entryPrice: row.entryPrice === null ? null : Number(row.entryPrice),
      targetPrice: row.targetPrice === null ? null : Number(row.targetPrice),
      outcome: row.status,
      durationSeconds: row.durationSeconds,
    });

    const oldScore = row.scoreDelta === null ? null : Number(row.scoreDelta);
    const newScore = scored?.score ?? null;
    before += oldScore ?? 0;
    after += newScore ?? 0;

    const same =
      oldScore === null && newScore === null
        ? row.scoringVersion === (scored === null ? null : String(scored.scoreVersion))
        : oldScore !== null && newScore !== null && Math.abs(oldScore - newScore) < 1e-9;

    if (same && row.scoringVersion === String(SCORE_VERSION)) {
      unchanged += 1;
      continue;
    }

    if (newScore === null) nowUnscorable += 1;
    else if (oldScore === null) newlyScored += 1;
    else changed += 1;

    console.log(
      `  ${row.ticker.padEnd(5)} ${row.status.padEnd(8)} ` +
        `${oldScore === null ? "N/A" : formatScore(oldScore)} -> ` +
        `${newScore === null ? "N/A" : formatScore(newScore)}` +
        `  (v${row.scoringVersion ?? "-"} -> v${scored?.scoreVersion ?? "-"})`,
    );

    if (args.dryRun) continue;

    await prisma.wsbBanbets.update({
      where: { id: row.id },
      data: {
        scoreDelta: newScore,
        // Stamped even when the score is null: it records that this version
        // examined the row, which is what makes the next pass skip it.

        magnitudeFactor: scored?.magnitudeFactor ?? null,
        speedFactor: scored?.speedFactor ?? null,
        targetMove: scored?.targetMovePct ?? null,
        scoringVersion: String(SCORE_VERSION),
      },
    });
  }

  console.log(
    `\nexamined ${rows.length}  rescored ${changed}  newly scored ${newlyScored}  ` +
      `now unscorable ${nowUnscorable}  unchanged ${unchanged}`,
  );
  console.log(`score total ${formatScore(before)} -> ${formatScore(after)}`);
  if (args.dryRun) console.log("\nNothing written. Re-run without --dry-run to apply.");
  if (rows.length === args.batchSize) {
    console.log(`\nBatch was full — run again to continue past ${rows.length} rows.`);
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("rescore failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
