import { writeFileSync } from "node:fs";

import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { hashAuthor } from "../repositories/redditContent.repository.js";
import { BANBET_BOT_AUTHOR } from "../services/wsb/banbetBotParser.service.js";

/**
 * Export the bot's real comments, and the parent comments they reply to, as
 * JSON — so the TEST database can be seeded with genuine messages instead of
 * hand-written approximations.
 *
 * READ-ONLY against whatever DATABASE_URL points at.
 *
 *   npx tsx src/scripts/exportBanbetFixtures.ts <out.json>
 */
async function main(): Promise<void> {
  const out = process.argv[2];
  if (!out) throw new Error("usage: exportBanbetFixtures.ts <out.json>");

  const bot = await prisma.socialComments.findMany({
    where: { authorHash: hashAuthor(BANBET_BOT_AUTHOR) },
    orderBy: { fetchedAt: "asc" },
  });

  // The bettor's own `!banbet` comment is what ties a confirmation to a
  // person, so the fixture is useless without it.
  const parentIds = bot.map((c) => c.parentCommentId).filter((v): v is string => Boolean(v));
  const parents = parentIds.length
    ? await prisma.socialComments.findMany({ where: { externalId: { in: parentIds } } })
    : [];

  const rows = [...parents, ...bot];
  writeFileSync(out, JSON.stringify(rows, null, 2), "utf8");
  console.log(`exported ${bot.length} bot comments + ${parents.length} parents -> ${out}`);
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
