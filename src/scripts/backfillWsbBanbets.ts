import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import {
  ingestBanbetsFromBot,
  type BanbetIngestResult,
} from "../services/arena/banbetIngest.service.js";
import {
  readBotCursor,
  syncBanbetBotComments,
} from "../services/wsb/banbetBotStream.service.js";

/**
 * HISTORICAL BANBET BACKFILL.
 *
 *   npm run wsb:banbets:backfill -- --dry-run
 *   npm run wsb:banbets:backfill -- --from 2026-09-01 --batch-size 200
 *
 * Reprocesses bot messages ALREADY STORED in `social_comments` through the
 * same service the scheduled worker uses. There is deliberately no parser
 * here: a backfill that read messages differently from the worker would
 * produce a history the worker could never reproduce.
 *
 * COSTS NOTHING UPSTREAM. It issues no provider request, so it cannot download
 * Reddit history. If a period's comments were never collected, that is a
 * coverage gap this reports rather than fills — see the coverage summary it
 * prints. Fetching missing history is a separate, explicitly chosen operation.
 *
 * SAFE TO INTERRUPT AND RE-RUN. Confirmations are keyed on the bot comment's
 * own id and outcomes only ever move an OPEN bet, so a second pass updates
 * nothing it already did; it reports those as `duplicateMessages`.
 *
 * DRY RUN IS THE DEFAULT POSTURE, not a courtesy: pass --dry-run first, read
 * the counts, then run for real.
 */

interface Args {
  dryRun: boolean;
  from?: Date;
  to?: Date;
  batchSize: number;
  /**
   * PHASE B/C: pull the bot's own history from the free archive first.
   *
   * Without it the command is PHASE A — reprocess what Postgres already holds,
   * which costs nothing and reaches only as far back as the general comment
   * sync has been running. With it, the archive's author query reaches the
   * bot's first message, which is months further back.
   */
  fetch: boolean;
  /** Request ceiling for the fetch, so one run's cost is knowable up front. */
  maxPages: number;
  /** Continue from the stored checkpoint instead of --from. */
  resume: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, batchSize: 500, fetch: false, maxPages: 20, resume: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--dry-run") args.dryRun = true;
    else if (flag === "--fetch") args.fetch = true;
    else if (flag === "--resume") args.resume = true;
    else if (flag === "--max-pages" && value) {
      args.maxPages = Number(value);
      i += 1;
    }
    else if (flag === "--from" && value) {
      args.from = new Date(value);
      i += 1;
    } else if (flag === "--to" && value) {
      args.to = new Date(value);
      i += 1;
    } else if (flag === "--batch-size" && value) {
      args.batchSize = Number(value);
      i += 1;
    } else if (flag?.startsWith("--")) {
      throw new Error(`unknown flag ${flag}`);
    }
  }
  if (args.from && Number.isNaN(args.from.getTime())) throw new Error("--from is not a date");
  if (args.to && Number.isNaN(args.to.getTime())) throw new Error("--to is not a date");
  if (!Number.isFinite(args.batchSize) || args.batchSize <= 0) {
    throw new Error("--batch-size must be a positive number");
  }
  if (!Number.isFinite(args.maxPages) || args.maxPages <= 0) {
    throw new Error("--max-pages must be a positive number");
  }
  if (args.resume && args.from) {
    throw new Error("--resume and --from disagree about where to start; pass one");
  }
  return args;
}

/** What the stored comments actually cover, so a gap is never read as "no bets". */
async function reportCoverage(): Promise<void> {
  const rows = await prisma.$queryRaw<
    { rows: bigint; oldest: Date | null; newest: Date | null }[]
  >`
    SELECT count(*) AS rows, min(posted_at) AS oldest, max(posted_at) AS newest
      FROM social_comments
     WHERE lower(subreddit) = 'wallstreetbets'`;
  const c = rows[0];
  console.log(
    `stored r/wallstreetbets comments: ${Number(c?.rows ?? 0)} ` +
      `covering ${c?.oldest?.toISOString().slice(0, 10) ?? "-"} .. ` +
      `${c?.newest?.toISOString().slice(0, 10) ?? "-"}`,
  );
  console.log(
    "Anything outside that range cannot be backfilled from the database; it was never collected.\n",
  );
}

function printResult(r: BanbetIngestResult): void {
  const line = (label: string, value: unknown) =>
    console.log(`  ${label.padEnd(28)} ${String(value)}`);

  console.log(r.dryRun ? "\n── DRY RUN — nothing written ──" : "\n── BACKFILL APPLIED ──");
  line("bot messages scanned", r.commentsScanned);
  line("impostor messages rejected", r.botIdentityRejected);
  line("confirmations parsed", r.createdMessagesParsed);
  line("outcomes parsed", r.resultMessagesParsed);
  line("status replies", r.statusMessagesDetected);
  line("rejected commands", r.errorMessagesDetected);
  line("parse failures", r.parseFailures);
  line("unreadable deadlines", r.invalidDeadlines);
  line(r.dryRun ? "would create" : "created", r.newConfirmedBanbets);
  line("already present", r.existingConfirmedBanbets);
  line(r.dryRun ? "would resolve won" : "resolved won", r.resolvedWon);
  line(r.dryRun ? "would resolve lost" : "resolved lost", r.resolvedLost);
  line(r.dryRun ? "would resolve expired" : "resolved expired", r.resolvedExpired);
  line("duplicates prevented", r.duplicateMessages);
  line("unmatched outcomes", r.unmatchedResults);
  line("ambiguous outcomes", r.ambiguousResults);
  line("database errors", r.databaseErrors);
  line("oldest message processed", r.oldestProcessedCommentAt ?? "-");
  line("latest message processed", r.latestProcessedCommentAt ?? "-");
  line("duration", `${r.durationMs}ms`);

  if (r.parseFailures > 0 || r.invalidDeadlines > 0) {
    console.log(
      "\nSome bot messages were not usable. They are logged above with their ids; " +
        "a recurring shape there means the bot's format moved again.",
    );
  }
  if (r.unmatchedResults > 0) {
    console.log(
      "\nUnmatched outcomes are NOT lost: every later run retries them, so they " +
        "resolve on their own if the missing confirmation is collected.",
    );
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const raw = process.env.DATABASE_URL ?? "";
  const host = /@([^/:]+)/.exec(raw)?.[1] ?? "unknown";
  console.log(`target: ${host} (NODE_ENV=${process.env.NODE_ENV ?? "unset"})`);
  console.log(
    `mode:   ${args.dryRun ? "DRY RUN" : "WRITE"}  batch=${args.batchSize}` +
      `${args.from ? ` from=${args.from.toISOString().slice(0, 10)}` : ""}` +
      `${args.to ? ` to=${args.to.toISOString().slice(0, 10)}` : ""}\n`,
  );

  await reportCoverage();

  // ── Optional phase B/C: widen what there is to process ──────────────────
  if (args.fetch) {
    const checkpoint = await readBotCursor();
    console.log(
      `── FETCHING the bot's own history from the archive ──
` +
        `  checkpoint: ${checkpoint?.toISOString() ?? "(none — cold start)"}
` +
        `  max requests: ${args.maxPages}`,
    );
    const pulled = await syncBanbetBotComments({
      ...(args.resume || !args.from ? {} : { since: args.from }),
      ...(args.to ? { until: args.to } : {}),
      maxPages: args.maxPages,
      dryRun: args.dryRun,
    });
    console.log(
      `  provider requests ${pulled.providerRequests}  rows ${pulled.rowsReceived}  ` +
        `new ${pulled.newComments}  duplicates ${pulled.duplicateComments}
` +
        `  covered ${pulled.oldestFetchedAt ?? "-"} .. ${pulled.newestFetchedAt ?? "-"}
` +
        `  checkpoint ${pulled.checkpointBefore ?? "-"} -> ${pulled.checkpointAfter ?? "-"}
` +
        `  reached end of history: ${pulled.reachedEnd ? "yes" : "no — run again to continue"}`,
    );
    for (const e of pulled.errors.slice(0, 5)) console.log(`  ERROR ${e}`);
    if (pulled.errors.length > 0) {
      console.log(
        `  ${pulled.errors.length} error(s); the checkpoint was NOT advanced past them.`,
      );
    }
    console.log();
  }

  const result = await ingestBanbetsFromBot({
    limit: args.batchSize,
    dryRun: args.dryRun,
    ...(args.from ? { from: args.from } : {}),
    ...(args.to ? { to: args.to } : {}),
  });

  printResult(result);

  if (args.dryRun) {
    console.log("\nRe-run without --dry-run to apply.");
  }
}


/**
 * Guarded, because a bare `main()` at module scope would run this the moment
 * anything imported the file — and then close the shared connection pool
 * underneath whatever else was using it.
 */
if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("backfill failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
