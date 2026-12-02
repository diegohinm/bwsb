import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { hashAuthor } from "../repositories/redditContent.repository.js";
import { env } from "../config/env.js";
import {
  isBanbetActiveStatusMessage,
  isBanbetErrorMessage,
  isBanbetProtocolMessage,
  isBanbetStatusMessage,
  isNonBetBotMessage,
  parseBanbetCommand,
  parseBanbetCreated,
  parseBanbetResult,
} from "../services/wsb/banbetBotParser.service.js";

/**
 * WHAT DID NOT PARSE, AND WHY.
 *
 * The worker reports a `parseFailures` count each tick. A count is enough to
 * notice a problem and useless for fixing one, so this replays every shipped
 * classifier over every bot message and prints the ones nothing recognised --
 * verbatim, truncated, with their ids.
 *
 * WHY IT MATTERS HERE. The r/wallstreetbets bot has changed its published
 * format four times already (weekday deadlines, weekday+date deadlines, word
 * durations, linked Markdown). Each change broke the pipeline silently. This is
 * how the fifth one gets noticed in minutes rather than months.
 *
 * Read-only.
 *
 *   npx tsx src/scripts/inspectBanbetParseFailures.ts
 */

async function main(): Promise<void> {
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  console.log(`target database host: ${host}`);

  const botHash = hashAuthor(env.WSB_BANBET_BOT_AUTHOR);
  const rows = await prisma.socialComments.findMany({
    where: { authorHash: botHash, subreddit: env.WSB_BANBET_SUBREDDIT },
    orderBy: { postedAt: "desc" },
    select: { externalId: true, postedAt: true, body: true },
  });
  console.log(`replaying ${rows.length} bot messages through the shipped parsers\n`);

  const tally = new Map<string, number>();
  const bump = (k: string) => tally.set(k, (tally.get(k) ?? 0) + 1);
  const failures: { id: string; at: string; body: string }[] = [];

  for (const row of rows) {
    const body = row.body ?? "";
    if (parseBanbetCreated(body)) bump("confirmation");
    else if (parseBanbetResult(body)) bump("verdict");
    else if (parseBanbetCommand(body)) bump("user command (echoed)");
    else if (isBanbetErrorMessage(body)) bump("rejected command");
    else if (isBanbetStatusMessage(body)) bump("no-active-bet reply");
    else if (isBanbetActiveStatusMessage(body)) bump("active-bet status table");
    else if (isNonBetBotMessage(body)) bump("other recognised non-bet");
    else if (!isBanbetProtocolMessage(body)) bump("not a banbet message at all");
    else {
      bump("UNRECOGNISED");
      failures.push({
        id: row.externalId,
        at: row.postedAt?.toISOString() ?? "-",
        body: body.replace(/\s+/g, " ").slice(0, 240),
      });
    }
  }

  for (const [kind, count] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(6)}  ${kind}`);
  }

  if (failures.length === 0) {
    console.log("\nEverything the bot published was recognised.");
    return;
  }

  console.log(`\n── ${failures.length} UNRECOGNISED MESSAGES ──`);
  for (const f of failures.slice(0, 40)) {
    console.log(`\n  ${f.id}  ${f.at}`);
    console.log(`    ${f.body}`);
  }
  if (failures.length > 40) console.log(`\n  ... and ${failures.length - 40} more`);
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("inspection failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
