import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { parseBotDeadline } from "../services/arena/banbetIngest.service.js";
import {
  isNonBetBotMessage,
  parseBanbetCommand,
  parseBanbetCreated,
  parseBanbetResult,
} from "../services/wsb/banbetBotParser.service.js";

/**
 * READ-ONLY BANBET DIAGNOSTIC.
 *
 * Answers one question with evidence instead of inference: at which stage does
 * the r/wallstreetbets banbet pipeline actually stop?
 *
 *   comments collected → commands present → bot replies present → parsed →
 *   persisted → confirmed → resolved → exposed
 *
 * Writes nothing. Prints no connection string and no author hash.
 *
 *   npx tsx src/scripts/diagnoseBanbets.ts
 */

function heading(text: string): void {
  console.log(`\n── ${text} ${"─".repeat(Math.max(0, 68 - text.length))}`);
}

const n = (v: unknown): number => Number(v ?? 0);

async function main(): Promise<void> {
  // Which database is this? Printed as host + database only, never credentials.
  const raw = process.env.DATABASE_URL ?? "";
  const host = /@([^/:]+)/.exec(raw)?.[1] ?? "unknown";
  const dbName = /\/([^/?]+)(\?|$)/.exec(raw)?.[1] ?? "unknown";
  heading("TARGET");
  console.log(`host=${host} db=${dbName} NODE_ENV=${process.env.NODE_ENV ?? "unset"}`);

  // ── Stage 1: is anything being collected at all? ──────────────────────────
  heading("STAGE 1 — Reddit ingestion (posts vs comments are separate streams)");
  const [posts, comments] = await Promise.all([
    prisma.socialPosts.count(),
    prisma.socialComments.count(),
  ]);
  console.log(`social_posts=${posts}  social_comments=${comments}`);

  const bySub = await prisma.$queryRaw<
    { subreddit: string | null; rows: bigint; newest: Date | null; oldest: Date | null }[]
  >`
    SELECT subreddit,
           count(*)       AS rows,
           max(posted_at) AS newest,
           min(posted_at) AS oldest
      FROM social_comments
     GROUP BY subreddit
     ORDER BY count(*) DESC
     LIMIT 10`;
  for (const r of bySub) {
    console.log(
      `  ${String(r.subreddit).padEnd(16)} ${String(n(r.rows)).padStart(7)} rows  ` +
        `oldest=${r.oldest?.toISOString().slice(0, 10) ?? "-"}  ` +
        `newest=${r.newest?.toISOString() ?? "-"}`,
    );
  }

  // ── Stage 2: do the protocol's messages exist in those comments? ──────────
  heading("STAGE 2 — banbet protocol messages present in stored comments");
  const shapes = await prisma.$queryRaw<
    {
      commands: bigint;
      bare_status: bigint;
      created: bigint;
      won: bigint;
      lost: bigint;
      expired: bigint;
      no_active: bigint;
      errors: bigint;
      any_banbet: bigint;
    }[]
  >`
    SELECT count(*) FILTER (WHERE body ILIKE '%!banbet %')            AS commands,
           count(*) FILTER (WHERE btrim(body) ILIKE '!banbet')        AS bare_status,
           count(*) FILTER (WHERE body ILIKE '%BanBet Created%')      AS created,
           count(*) FILTER (WHERE body ILIKE '%BanBet Won%')          AS won,
           count(*) FILTER (WHERE body ILIKE '%BanBet Lost%')         AS lost,
           count(*) FILTER (WHERE body ILIKE '%BanBet Expired%')      AS expired,
           count(*) FILTER (WHERE body ILIKE '%No Active BanBet%')    AS no_active,
           count(*) FILTER (WHERE body ILIKE '%BanBet Error%')        AS errors,
           count(*) FILTER (WHERE body ILIKE '%banbet%')              AS any_banbet
      FROM social_comments`;
  const s = shapes[0];
  console.log(`  user commands "!banbet X ..."   ${n(s?.commands)}`);
  console.log(`  bare "!banbet" status requests  ${n(s?.bare_status)}`);
  console.log(`  bot "BanBet Created"            ${n(s?.created)}`);
  console.log(`  bot "BanBet Won"                ${n(s?.won)}`);
  console.log(`  bot "BanBet Lost"               ${n(s?.lost)}`);
  console.log(`  bot "BanBet Expired"            ${n(s?.expired)}`);
  console.log(`  bot "No Active BanBet"          ${n(s?.no_active)}`);
  console.log(`  bot "BanBet Error"              ${n(s?.errors)}`);
  console.log(`  any mention of "banbet"         ${n(s?.any_banbet)}`);

  // ── Stage 3: what got persisted? ──────────────────────────────────────────
  heading("STAGE 3 — wsb_banbets contents");
  const banbets = await prisma.$queryRaw<
    {
      confirmation: string;
      status: string;
      source: string | null;
      is_mock: boolean;
      rows: bigint;
      with_entry: bigint;
      with_result: bigint;
    }[]
  >`
    SELECT confirmation,
           status,
           source,
           is_mock,
           count(*)                                        AS rows,
           count(*) FILTER (WHERE entry_price IS NOT NULL) AS with_entry,
           count(*) FILTER (WHERE result_pct IS NOT NULL)  AS with_result
      FROM wsb_banbets
     GROUP BY confirmation, status, source, is_mock
     ORDER BY count(*) DESC`;
  if (banbets.length === 0) console.log("  (table is empty)");
  for (const r of banbets) {
    console.log(
      `  confirmation=${r.confirmation.padEnd(10)} status=${r.status.padEnd(8)} ` +
        `source=${String(r.source ?? "-").padEnd(12)} mock=${r.is_mock ? "Y" : "n"} ` +
        `rows=${String(n(r.rows)).padStart(5)} entry=${n(r.with_entry)} result=${n(r.with_result)}`,
    );
  }

  // ── Stage 4: the join the ingestion depends on ────────────────────────────
  // A "Created" message is tied to its bettor through parent_comment_id. If
  // that is null, the bettor is unknown and phase 1 invents a per-bet identity.
  heading("STAGE 4 — can a Created message be tied to its bettor?");
  const parents = await prisma.$queryRaw<
    { created_rows: bigint; with_parent: bigint; parent_resolvable: bigint }[]
  >`
    SELECT count(*)                                      AS created_rows,
           count(*) FILTER (WHERE c.parent_comment_id IS NOT NULL) AS with_parent,
           count(*) FILTER (WHERE p.external_id IS NOT NULL)       AS parent_resolvable
      FROM social_comments c
      LEFT JOIN social_comments p ON p.external_id = c.parent_comment_id
     WHERE c.body ILIKE '%BanBet Created%'`;
  const p0 = parents[0];
  console.log(
    `  Created messages=${n(p0?.created_rows)}  ` +
      `with parent_comment_id=${n(p0?.with_parent)}  ` +
      `parent row actually stored=${n(p0?.parent_resolvable)}`,
  );

  // ── Stage 5: who writes these messages? ──────────────────────────────────
  // Author hashes are never printed. Only how many DISTINCT authors produced
  // bot-shaped messages: more than one means shape alone cannot identify the bot.
  heading("STAGE 5 — bot identity");
  const authors = await prisma.$queryRaw<
    { distinct_authors: bigint; null_authors: bigint }[]
  >`
    SELECT count(DISTINCT author_hash)                   AS distinct_authors,
           count(*) FILTER (WHERE author_hash IS NULL)   AS null_authors
      FROM social_comments
     WHERE body ILIKE '%BanBet Created%'
        OR body ILIKE '%BanBet Won%'
        OR body ILIKE '%BanBet Lost%'
        OR body ILIKE '%BanBet Expired%'`;
  console.log(
    `  distinct author hashes writing bot-shaped messages=${n(authors[0]?.distinct_authors)} ` +
      `(null author_hash=${n(authors[0]?.null_authors)})`,
  );

  // ── Stage 6: did the jobs run, and what did they report? ─────────────────
  heading("STAGE 6 — worker_runs for the banbet pipeline");
  const runs = await prisma.$queryRaw<
    { job: string; status: string; rows: bigint; last_run: Date | null }[]
  >`
    SELECT job_name AS job, status, count(*) AS rows, max(started_at) AS last_run
      FROM worker_runs
     WHERE job_name IN ('refreshWsbBanbets','resolveYoloBets','syncRedditComments','syncRedditPosts')
     GROUP BY job_name, status
     ORDER BY job_name, count(*) DESC`;
  if (runs.length === 0) console.log("  (no worker_runs rows for these jobs)");
  for (const r of runs) {
    console.log(
      `  ${r.job.padEnd(20)} ${r.status.padEnd(24)} runs=${String(n(r.rows)).padStart(6)} ` +
        `last=${r.last_run?.toISOString() ?? "-"}`,
    );
  }

  const latest = await prisma.$queryRaw<
    { job: string; started_at: Date; status: string; metadata: unknown }[]
  >`
    SELECT DISTINCT ON (job_name) job_name AS job, started_at, status, metadata
      FROM worker_runs
     WHERE job_name IN ('refreshWsbBanbets','resolveYoloBets','syncRedditComments')
     ORDER BY job_name, started_at DESC`;
  heading("STAGE 6b — latest metadata per job");
  for (const r of latest) {
    console.log(`  ${r.job} @ ${r.started_at.toISOString()} [${r.status}]`);
    console.log(`    ${JSON.stringify(r.metadata)}`);
  }

  // ── Stage 7: real stored examples, truncated ─────────────────────────────
  heading("STAGE 7 — sample stored bot messages (truncated)");
  const samples = await prisma.socialComments.findMany({
    where: { body: { contains: "BanBet", mode: "insensitive" } },
    orderBy: { postedAt: "desc" },
    take: 8,
    select: {
      externalId: true,
      parentCommentId: true,
      subreddit: true,
      provider: true,
      postedAt: true,
      body: true,
    },
  });
  if (samples.length === 0) console.log("  (none)");
  for (const c of samples) {
    console.log(
      `\n  id=${c.externalId} parent=${c.parentCommentId ?? "-"} ` +
        `sub=${c.subreddit} provider=${c.provider} at=${c.postedAt?.toISOString() ?? "-"}`,
    );
    console.log(`    ${(c.body ?? "").replace(/\s+/g, " ").slice(0, 220)}`);
  }

  // ── Stage 8: replay the parsers over the real bodies ─────────────────────
  // THE DECISIVE TEST. Everything above says the messages are stored; this says
  // whether the shipped parsers and the shipped QUERY can actually see them.
  // The `contains` filters below are deliberately case-SENSITIVE, exactly as
  // botMessages() issues them in production — Prisma's `contains` compiles to
  // LIKE unless `mode: "insensitive"` is passed.
  heading("STAGE 8 — parser replay against stored bodies");

  const createdExact = await prisma.socialComments.count({
    where: { body: { contains: "BanBet Created" } },
  });
  const createdInsensitive = await prisma.socialComments.count({
    where: { body: { contains: "BanBet Created", mode: "insensitive" } },
  });
  console.log(
    `  production query (case-sensitive) sees ${createdExact} Created; ` +
      `case-insensitive sees ${createdInsensitive}`,
  );

  // The production result query: "BanBet" AND ("Won" OR "Lost"). Note it has no
  // "Expired" branch even though parseBanbetResult accepts Expired.
  const resultExact = await prisma.socialComments.count({
    where: {
      body: { contains: "BanBet" },
      OR: [{ body: { contains: "Won" } }, { body: { contains: "Lost" } }],
    },
  });
  const resultWithExpired = await prisma.socialComments.count({
    where: {
      body: { contains: "BanBet" },
      OR: [
        { body: { contains: "Won" } },
        { body: { contains: "Lost" } },
        { body: { contains: "Expired" } },
      ],
    },
  });
  console.log(
    `  production result query sees ${resultExact}; adding an Expired branch sees ${resultWithExpired}`,
  );

  const all = await prisma.socialComments.findMany({
    where: { body: { contains: "banbet", mode: "insensitive" } },
    orderBy: { postedAt: "asc" },
    select: { externalId: true, body: true, postedAt: true, parentCommentId: true },
  });

  let okCreated = 0;
  let okResult = 0;
  let okCommand = 0;
  let nonBet = 0;
  let unclassified = 0;

  for (const row of all) {
    const body = row.body ?? "";
    const oneLine = body.replace(/\s+/g, " ").slice(0, 110);

    const created = parseBanbetCreated(body);
    if (created) {
      okCreated += 1;
      const deadline = parseBotDeadline(created.expiresAtRaw, row.postedAt ?? new Date());
      console.log(
        `  [CREATED ok] ${created.ticker} entry=${created.entryPrice} target=${created.targetPrice} ` +
          `side=${created.side} rawDeadline="${created.expiresAtRaw}" ` +
          `=> deadline=${deadline ? deadline.toISOString() : "NULL (row is SKIPPED)"}`,
      );
      continue;
    }
    const result = parseBanbetResult(body);
    if (result) {
      okResult += 1;
      console.log(
        `  [RESULT ok] ${result.outcome.toUpperCase()} ${result.ticker} /u/${result.username} ` +
          `entry=${result.entryPrice} target=${result.targetPrice} move=${result.targetMovePct.toFixed(4)}% (bot said ${result.reportedMovePct}%) ` +
          `ran="${result.durationRaw}"`,
      );
      continue;
    }
    const command = parseBanbetCommand(body);
    if (command) {
      okCommand += 1;
      continue;
    }
    if (isNonBetBotMessage(body)) {
      nonBet += 1;
      continue;
    }
    unclassified += 1;
    if (/BanBet (Created|Won|Lost|Expired)/i.test(body)) {
      console.log(`  [PARSE FAILURE on a bot-shaped message] ${row.externalId}: ${oneLine}`);
    }
  }

  console.log(
    `\n  parsed: created=${okCreated} results=${okResult} commands=${okCommand} ` +
      `non-bet(status/error)=${nonBet} unclassified=${unclassified}`,
  );
}


/**
 * Guarded, because a bare `main()` at module scope would run this the moment
 * anything imported the file — and then close the shared connection pool
 * underneath whatever else was using it.
 */
if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("diagnostic failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
