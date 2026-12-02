import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma } from "../lib/prisma.js";
import {
  recoverBanbetBettors,
  type ParentRecoveryResult,
} from "../services/wsb/banbetParentRecovery.service.js";

/**
 * RECOVER THE BETTOR BEHIND EACH BANBET.
 *
 *   npm run wsb:banbets:recover-bettors -- --dry-run
 *   npm run wsb:banbets:recover-bettors -- --limit 200
 *   npm run wsb:banbets:recover-bettors -- --limit 500 --all
 *
 * A "BanBet Created" message is the bot replying to somebody's `!banbet`
 * command, and it never names that somebody. The handle lives in the parent
 * comment, which the bot-only stream does not collect -- so an open bet had no
 * owner. This fetches the missing parents from Arctic Shift's batch id endpoint
 * and attributes the bets.
 *
 * BOUNDED AND PACED. --limit caps the bets attempted, parents are fetched fifty
 * at a time, and each batch waits out the archive's pacing. The worst-case
 * request count is ceil(limit / 50).
 *
 * COSTS NOTHING UPSTREAM ON A DRY RUN: it resolves from stored comments only
 * and reports how many parents the archive would have to supply.
 *
 * ACTIVE BETS FIRST by default, because those are the ones whose missing handle
 * is visible -- a settled bet already carries the handle from the bot's own
 * outcome message. Pass --all to work through everything in creation order.
 */

interface Args {
  dryRun: boolean;
  limit: number;
  batchSize: number;
  activeFirst: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, limit: 500, batchSize: 50, activeFirst: true };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--all") args.activeFirst = false;
    else if (flag === "--limit" && value) {
      args.limit = Number(value);
      i += 1;
    } else if (flag === "--batch-size" && value) {
      args.batchSize = Number(value);
      i += 1;
    } else if (flag?.startsWith("--")) throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isFinite(args.limit) || args.limit <= 0) throw new Error("--limit must be positive");
  if (!Number.isFinite(args.batchSize) || args.batchSize <= 0) {
    throw new Error("--batch-size must be positive");
  }
  return args;
}

function print(r: ParentRecoveryResult): void {
  const line = (label: string, value: unknown) =>
    console.log(`  ${label.padEnd(34)} ${String(value)}`);

  console.log(r.dryRun ? "\n── DRY RUN — nothing written ──" : "\n── RECOVERY APPLIED ──");
  line("bets with no known bettor", r.candidates);
  line("resolved from stored comments", r.resolvedFromDatabase);
  line("parents only the archive has", r.needArchive);
  line("resolved from the archive", r.resolvedFromArchive);
  line("parent comments cached", r.parentCommentsStored);
  line("left unresolved (own key)", r.markedUnresolved);
  console.log("  rejections, by reason:");
  line("  parent not in the archive", r.rejectedNotInArchive);
  line("  author deleted or removed", r.rejectedDeletedAuthor);
  line("  no !banbet command in body", r.rejectedNoCommand);
  line("  command names another ticker", r.rejectedTickerMismatch);
  line("  parent postdates the reply", r.rejectedTimestamp);
  line("  parent is the bot itself", r.rejectedIsBot);
  line("archive requests", r.providerRequests);
  line("archive throttles absorbed", r.providerThrottles);
  line("database errors", r.databaseErrors);
  if (r.errors.length > 0) {
    console.log("\n  errors:");
    for (const e of r.errors.slice(0, 10)) console.log(`    ${e}`);
  }
  const attempted = r.resolvedFromDatabase + r.resolvedFromArchive;
  if (r.candidates > 0) {
    console.log(
      `\n  identified ${attempted} of ${r.candidates} (${((attempted / r.candidates) * 100).toFixed(1)}%).`,
    );
  }
  if (r.candidates === r.markedUnresolved + attempted && r.candidates > 0) {
    console.log("  Every candidate was either identified or given a key of its own.");
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  console.log(`target database host: ${host}`);
  console.log(
    `mode: ${args.dryRun ? "DRY RUN" : "WRITE"}  limit=${args.limit}  ` +
      `batch=${args.batchSize}  order=${args.activeFirst ? "active bets first" : "newest first"}`,
  );
  console.log(`worst-case archive requests: ${Math.ceil(args.limit / args.batchSize)}`);

  print(
    await recoverBanbetBettors({
      dryRun: args.dryRun,
      limit: args.limit,
      batchSize: args.batchSize,
      activeFirst: args.activeFirst,
    }),
  );
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("bettor recovery failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
