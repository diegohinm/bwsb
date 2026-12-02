import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma } from "../lib/prisma.js";
import { ingestBanbetsFromBot } from "../services/arena/banbetIngest.service.js";

/**
 * RECONCILE VERDICTS THAT NEVER SETTLED ANYTHING.
 *
 *   npm run wsb:banbets:reconcile -- --dry-run
 *   npm run wsb:banbets:reconcile -- --limit 1000 --passes 5
 *
 * THE PROBLEM IT SOLVES. Routine processing walks forward from a checkpoint,
 * which is what keeps a sixty-second job cheap. But a "BanBet Won" message read
 * BEFORE its confirmation was collected has nothing to settle, and the
 * checkpoint then moves past it permanently. When a deeper backfill later
 * supplies that confirmation, the verdict is already behind the checkpoint: the
 * bet sits in `awaiting_outcome` for ever while the message that resolves it is
 * sitting in the same database.
 *
 * This selects exactly the verdicts no bet claims -- an anti-join on
 * `outcome_comment_id` -- and runs them through the same phase 2 as everything
 * else. One parser, one matching rule, one lifecycle.
 *
 * IT CANNOT INVENT AN OUTCOME. A verdict that still matches nothing stays
 * unmatched and is reported as such; a verdict matching two live bets is left
 * alone as ambiguous. Nothing is resolved from a market price and nothing is
 * assumed to be a loss.
 *
 * COSTS NOTHING UPSTREAM: no provider request, database only.
 */

interface Args {
  dryRun: boolean;
  limit: number;
  passes: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, limit: 500, passes: 1 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--limit" && value) {
      args.limit = Number(value);
      i += 1;
    } else if (flag === "--passes" && value) {
      args.passes = Number(value);
      i += 1;
    } else if (flag?.startsWith("--")) throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isFinite(args.limit) || args.limit <= 0) throw new Error("--limit must be positive");
  if (!Number.isFinite(args.passes) || args.passes <= 0) throw new Error("--passes must be positive");
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  console.log(`target database host: ${host}`);
  console.log(`mode: ${args.dryRun ? "DRY RUN" : "WRITE"}  limit=${args.limit}  passes=${args.passes}\n`);

  let totalResolved = 0;
  let totalRecovered = 0;
  for (let pass = 1; pass <= args.passes; pass += 1) {
    const r = await ingestBanbetsFromBot({
      limit: args.limit,
      dryRun: args.dryRun,
      reconcileUnmatched: true,
    });
    const resolved = r.resolvedWon + r.resolvedLost + r.resolvedExpired;
    totalResolved += resolved;
    totalRecovered += r.historicalBanbetsRecovered;
    console.log(
      `pass ${pass}: examined ${r.commentsScanned}  resolved ${resolved} ` +
        `(won ${r.resolvedWon} lost ${r.resolvedLost} expired ${r.resolvedExpired})  ` +
        `recovered-as-historical ${r.historicalBanbetsRecovered}  ` +
        `identity-matched ${r.matchedByIdentity}  terms-matched ${r.matchedByTermsOnly}  ` +
        `identity-conflicts ${r.identityConflictsRejected}  ` +
        `ambiguous ${r.ambiguousResults}  still unmatched ${r.unmatchedResults}  ` +
        `errors ${r.databaseErrors}`,
    );
    // Nothing examined means the set is empty and another pass would read the
    // same nothing.
    if (r.commentsScanned === 0) break;
    if (!r.hasMore && resolved === 0 && r.historicalBanbetsRecovered === 0) {
      console.log("  Nothing left this pass could change.");
      break;
    }
  }

  console.log(`\ntotal resolved ${totalResolved}  total recovered ${totalRecovered}`);
  if (args.dryRun) console.log("Nothing written. Re-run without --dry-run to apply.");
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("reconciliation failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
