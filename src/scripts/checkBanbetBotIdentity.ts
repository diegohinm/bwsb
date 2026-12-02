import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { hashAuthor } from "../repositories/redditContent.repository.js";

/**
 * Confirm WHO writes the banbet messages, by hash rather than by assumption.
 *
 * Read-only. Prints hashes, which are one-way and already stored in the clear
 * in every row of social_comments; it prints no usernames it did not start with.
 *
 *   npx tsx src/scripts/checkBanbetBotIdentity.ts
 */

/** Handles worth testing: the one the parser names, plus plausible variants. */
const CANDIDATES = [
  "verified-trader",
  "Verified-Trader",
  "verified_trader",
  "VerifiedTrader",
  "wsb-banbet",
  "AutoModerator",
];

async function main(): Promise<void> {
  const rows = await prisma.$queryRaw<
    { author_hash: string | null; bot_shaped: bigint; total: bigint }[]
  >`
    SELECT author_hash,
           count(*) FILTER (
             WHERE body ILIKE '%BanBet Created%'
                OR body ILIKE '%BanBet Won%'
                OR body ILIKE '%BanBet Lost%'
                OR body ILIKE '%BanBet Expired%'
                OR body ILIKE '%BanBet Error%'
                OR body ILIKE '%No Active BanBet%'
           ) AS bot_shaped,
           count(*) AS total
      FROM social_comments
     GROUP BY author_hash
    HAVING count(*) FILTER (
             WHERE body ILIKE '%BanBet Created%'
                OR body ILIKE '%BanBet Won%'
                OR body ILIKE '%BanBet Lost%'
                OR body ILIKE '%BanBet Expired%'
                OR body ILIKE '%BanBet Error%'
                OR body ILIKE '%No Active BanBet%'
           ) > 0
     ORDER BY 2 DESC`;

  console.log("Authors that have written at least one bot-shaped message:\n");
  for (const r of rows) {
    console.log(
      `  ${String(r.author_hash).padEnd(20)} bot-shaped=${Number(r.bot_shaped)
        .toString()
        .padStart(4)}  all comments=${Number(r.total)}`,
    );
  }

  console.log("\nCandidate handles, hashed with the pipeline's own hashAuthor():\n");
  const seen = new Set(rows.map((r) => r.author_hash));
  for (const handle of CANDIDATES) {
    const h = hashAuthor(handle);
    console.log(`  ${handle.padEnd(18)} -> ${h}  ${seen.has(h) ? "<<< MATCHES STORED" : ""}`);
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
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
