import { env } from "../config/env.js";
import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { parseBotDeadline } from "../services/arena/banbetIngest.service.js";
import {
  newRequestStats,
  searchComments,
  sleep,
  type ArcticShiftRequestStats,
} from "../services/wsb/arcticShiftComments.client.js";
import {
  isNonBetBotMessage,
  parseBanbetCommand,
  parseBanbetCreated,
  parseBanbetResult,
} from "../services/wsb/banbetBotParser.service.js";

/**
 * MONTH-BY-MONTH BANBET COVERAGE, READ-ONLY.
 *
 * WHY THIS EXISTS. The first implementation reported comment coverage of
 * "2026-06-12 through 2026-12-01" because those are the oldest and newest
 * stored timestamps. Two timestamps say nothing about what lies between them:
 * a corpus holding June and one December comment has exactly the same pair of
 * extremes as a complete six-month archive. This script refuses to infer
 * coverage from endpoints and counts every month separately, on both sides --
 * what the archive HAS, and what we HOLD.
 *
 * WRITES NOTHING. No checkpoint is read as state, none is advanced, no comment
 * or banbet is created. Safe against any database, including production.
 *
 *   npx tsx src/scripts/banbetCoverage.ts                 (database only, free)
 *   npx tsx src/scripts/banbetCoverage.ts --probe         (+ ask the archive)
 *   npx tsx src/scripts/banbetCoverage.ts --probe --days 35
 *
 * THE PROBE COSTS PROVIDER REQUESTS, which is why it is opt-in. It pages each
 * month with bounded `after`/`before` windows and stops at
 * --max-pages-per-month, so the worst-case request count is knowable before
 * the run: months x maxPagesPerMonth.
 */

interface Args {
  probe: boolean;
  from: string;
  to: string;
  maxPagesPerMonth: number;
  /** Day-level detail over the most recent N days. 0 disables. */
  days: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    probe: false,
    from: "2026-06",
    to: new Date().toISOString().slice(0, 7),
    maxPagesPerMonth: 40,
    days: 35,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--probe") args.probe = true;
    else if (flag === "--from" && value) {
      args.from = value;
      i += 1;
    } else if (flag === "--to" && value) {
      args.to = value;
      i += 1;
    } else if (flag === "--max-pages-per-month" && value) {
      args.maxPagesPerMonth = Number(value);
      i += 1;
    } else if (flag === "--days" && value) {
      args.days = Number(value);
      i += 1;
    } else if (flag?.startsWith("--")) throw new Error(`unknown flag ${flag}`);
  }
  if (!/^\d{4}-\d{2}$/.test(args.from)) throw new Error("--from must be YYYY-MM");
  if (!/^\d{4}-\d{2}$/.test(args.to)) throw new Error("--to must be YYYY-MM");
  return args;
}

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** UTC bounds of a `YYYY-MM`, in epoch seconds. */
function monthBounds(month: string): { start: number; end: number } {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const start = Date.UTC(y, m - 1, 1) / 1000;
  const end = Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) / 1000;
  return { start, end };
}

const n = (v: unknown): number => Number(v ?? 0);
const pad = (v: unknown, w: number): string => String(v).padStart(w);

interface MonthRow {
  month: string;
  available: number | null;
  collected: number;
  created: number;
  won: number;
  lost: number;
  expired: number;
  parsedConfirmations: number;
  parsedOutcomes: number;
  storedConfirmed: number;
  scored: number;
  parseFailures: number;
  unmatchedOutcomes: number;
}

/**
 * Count what the archive actually holds for one month.
 *
 * Paged rather than aggregated because Arctic Shift has no aggregation
 * endpoint -- /api/comments/aggregate is a 404. Returns null when the page
 * budget ran out, because a truncated count presented as a total is exactly
 * the mistake this script exists to catch.
 */
async function probeMonth(
  month: string,
  maxPages: number,
  stats: ArcticShiftRequestStats,
  delayMs: number,
): Promise<{ count: number | null; firstAt: string | null; lastAt: string | null }> {
  const { start, end } = monthBounds(month);
  let cursor = start - 1;
  let count = 0;
  let firstAt: string | null = null;
  let lastAt: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const rows = await searchComments(
      {
        author: env.WSB_BANBET_BOT_AUTHOR,
        subreddit: env.WSB_BANBET_SUBREDDIT,
        after: cursor,
        before: end,
        limit: 100,
        sort: "asc",
      },
      stats,
    );
    if (rows.length === 0) return { count, firstAt, lastAt };

    let newest = cursor;
    for (const row of rows) {
      const epoch = Number(row.created_utc);
      if (!Number.isFinite(epoch) || epoch >= end) continue;
      count += 1;
      const iso = new Date(epoch * 1000).toISOString();
      if (firstAt === null || iso < firstAt) firstAt = iso;
      if (lastAt === null || iso > lastAt) lastAt = iso;
      if (epoch > newest) newest = epoch;
    }
    if (newest <= cursor) return { count, firstAt, lastAt };
    cursor = newest;
    if (rows.length < 100) return { count, firstAt, lastAt };
    await sleep(delayMs);
  }
  // Budget exhausted: the real total is at least `count`, and saying so is the
  // whole point.
  return { count: null, firstAt, lastAt };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const host = /@([^/:]+)/.exec(process.env.DATABASE_URL ?? "")?.[1] ?? "unknown";
  const months = monthsBetween(args.from, args.to);

  console.log(`target database host: ${host}`);
  console.log(`bot: u/${env.WSB_BANBET_BOT_AUTHOR} in r/${env.WSB_BANBET_SUBREDDIT}`);
  console.log(`months: ${months.join(", ")}`);
  console.log(`archive probe: ${args.probe ? "ON" : "off (pass --probe)"}\n`);

  // ── What we hold, per month ───────────────────────────────────────────────
  const dbRows = await prisma.$queryRaw<
    {
      month: string;
      collected: bigint;
      created: bigint;
      won: bigint;
      lost: bigint;
      expired: bigint;
    }[]
  >`
    SELECT to_char(posted_at, 'YYYY-MM')                              AS month,
           count(*)                                                   AS collected,
           count(*) FILTER (WHERE body LIKE '%BanBet Created%')        AS created,
           count(*) FILTER (WHERE body LIKE '%BanBet Won%')            AS won,
           count(*) FILTER (WHERE body LIKE '%BanBet Lost%')           AS lost,
           count(*) FILTER (WHERE body LIKE '%BanBet Expired%')        AS expired
      FROM social_comments
     WHERE body ILIKE '%banbet%'
     GROUP BY 1
     ORDER BY 1`;

  const storedRows = await prisma.$queryRaw<
    { month: string; stored: bigint; scored: bigint }[]
  >`
    SELECT to_char(created_at, 'YYYY-MM')                            AS month,
           count(*)                                                 AS stored,
           count(*) FILTER (WHERE score_delta IS NOT NULL)           AS scored
      FROM wsb_banbets
     WHERE confirmation = 'confirmed' AND is_mock = false
     GROUP BY 1
     ORDER BY 1`;

  // Every banbet-shaped comment, replayed through the shipped parsers. This is
  // the only honest source for "parsed" and "parse failures": the SQL counts
  // above only know that the words appear.
  const bodies = await prisma.socialComments.findMany({
    where: { body: { contains: "banbet", mode: "insensitive" } },
    orderBy: { postedAt: "asc" },
    select: { externalId: true, body: true, postedAt: true },
  });

  const matchedOutcomeIds = new Set(
    (
      await prisma.wsbBanbets.findMany({
        where: { outcomeCommentId: { not: null } },
        select: { outcomeCommentId: true },
      })
    )
      .map((r) => r.outcomeCommentId)
      .filter((v): v is string => v !== null),
  );

  const byMonth = new Map<string, MonthRow>();
  const blank = (month: string): MonthRow => ({
    month,
    available: null,
    collected: 0,
    created: 0,
    won: 0,
    lost: 0,
    expired: 0,
    parsedConfirmations: 0,
    parsedOutcomes: 0,
    storedConfirmed: 0,
    scored: 0,
    parseFailures: 0,
    unmatchedOutcomes: 0,
  });
  const row = (month: string): MonthRow => {
    let r = byMonth.get(month);
    if (!r) {
      r = blank(month);
      byMonth.set(month, r);
    }
    return r;
  };

  for (const r of dbRows) {
    const m = row(r.month);
    m.collected = n(r.collected);
    m.created = n(r.created);
    m.won = n(r.won);
    m.lost = n(r.lost);
    m.expired = n(r.expired);
  }
  for (const r of storedRows) {
    const m = row(r.month);
    m.storedConfirmed = n(r.stored);
    m.scored = n(r.scored);
  }

  let deadlineRejections = 0;
  for (const c of bodies) {
    const month = (c.postedAt ?? new Date()).toISOString().slice(0, 7);
    const m = row(month);
    const body = c.body ?? "";

    const created = parseBanbetCreated(body);
    if (created) {
      const deadline = parseBotDeadline(created.expiresAtRaw, c.postedAt ?? new Date());
      if (deadline) m.parsedConfirmations += 1;
      else {
        m.parseFailures += 1;
        deadlineRejections += 1;
      }
      continue;
    }
    const outcome = parseBanbetResult(body);
    if (outcome) {
      m.parsedOutcomes += 1;
      if (!matchedOutcomeIds.has(c.externalId)) m.unmatchedOutcomes += 1;
      continue;
    }
    if (parseBanbetCommand(body) || isNonBetBotMessage(body)) continue;
    if (/BanBet (Created|Won|Lost|Expired)/i.test(body)) m.parseFailures += 1;
  }

  // ── What the archive holds, per month ─────────────────────────────────────
  const stats = newRequestStats();
  if (args.probe) {
    const delayMs = 1_500;
    for (const month of months) {
      const probe = await probeMonth(month, args.maxPagesPerMonth, stats, delayMs);
      row(month).available = probe.count;
      console.log(
        `  probed ${month}: available=${probe.count ?? `>=${args.maxPagesPerMonth * 100} (budget hit)`}` +
          `  first=${probe.firstAt?.slice(0, 10) ?? "-"}  last=${probe.lastAt?.slice(0, 10) ?? "-"}`,
      );
      await sleep(delayMs);
    }
    console.log(
      `\n  archive requests=${stats.requests} throttles=${stats.throttles} retries=${stats.retries}\n`,
    );
  }

  // ── The table ─────────────────────────────────────────────────────────────
  const header =
    "Month    | Avail | Collct |  Created |  Won |  Lost |  Exp |  pConf |  pOutc |  Stored | Scored | Fail | Unmatch";
  console.log(header);
  console.log("-".repeat(header.length));
  const all = months.slice();
  for (const m of byMonth.keys()) if (!all.includes(m)) all.push(m);
  all.sort();

  const totals = blank("TOTAL");
  for (const month of all) {
    const r = byMonth.get(month) ?? blank(month);
    totals.collected += r.collected;
    totals.created += r.created;
    totals.won += r.won;
    totals.lost += r.lost;
    totals.expired += r.expired;
    totals.parsedConfirmations += r.parsedConfirmations;
    totals.parsedOutcomes += r.parsedOutcomes;
    totals.storedConfirmed += r.storedConfirmed;
    totals.scored += r.scored;
    totals.parseFailures += r.parseFailures;
    totals.unmatchedOutcomes += r.unmatchedOutcomes;
    console.log(
      `${month.padEnd(8)} | ${pad(r.available ?? "?", 5)} | ${pad(r.collected, 6)} | ` +
        `${pad(r.created, 8)} | ${pad(r.won, 4)} | ${pad(r.lost, 5)} | ${pad(r.expired, 4)} | ` +
        `${pad(r.parsedConfirmations, 6)} | ${pad(r.parsedOutcomes, 6)} | ` +
        `${pad(r.storedConfirmed, 7)} | ${pad(r.scored, 6)} | ${pad(r.parseFailures, 4)} | ` +
        `${pad(r.unmatchedOutcomes, 7)}`,
    );
  }
  console.log("-".repeat(header.length));
  console.log(
    `TOTAL    | ${pad("", 5)} | ${pad(totals.collected, 6)} | ${pad(totals.created, 8)} | ` +
      `${pad(totals.won, 4)} | ${pad(totals.lost, 5)} | ${pad(totals.expired, 4)} | ` +
      `${pad(totals.parsedConfirmations, 6)} | ${pad(totals.parsedOutcomes, 6)} | ` +
      `${pad(totals.storedConfirmed, 7)} | ${pad(totals.scored, 6)} | ` +
      `${pad(totals.parseFailures, 4)} | ${pad(totals.unmatchedOutcomes, 7)}`,
  );
  console.log(
    "\nAvail=archive holds  Collct=stored comments  pConf/pOutc=parsed  " +
      "Fail=bot-shaped but unparsed  Unmatch=parsed outcome with no banbet row",
  );
  if (deadlineRejections > 0) {
    console.log(`\n  ${deadlineRejections} confirmations had an unreadable deadline.`);
  }

  // ── Day-level detail for the recent window the brief prioritises ──────────
  if (args.days > 0) {
    console.log(`\n── Daily collected-comment counts, last ${args.days} days ──`);
    const daily = await prisma.$queryRaw<{ day: string; rows: bigint }[]>`
      SELECT to_char(posted_at, 'YYYY-MM-DD') AS day, count(*) AS rows
        FROM social_comments
       WHERE body ILIKE '%banbet%'
         AND posted_at >= now() - (${args.days}::text || ' days')::interval
       GROUP BY 1
       ORDER BY 1`;
    if (daily.length === 0) console.log("  (no banbet comments at all in this window)");
    const seen = new Map(daily.map((d) => [d.day, n(d.rows)]));
    const today = new Date();
    let emptyDays = 0;
    for (let i = args.days - 1; i >= 0; i -= 1) {
      const d = new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10);
      const count = seen.get(d) ?? 0;
      if (count === 0) emptyDays += 1;
      console.log(`  ${d}  ${pad(count, 5)}${count === 0 ? "   <-- nothing collected" : ""}`);
    }
    console.log(`\n  ${emptyDays} of the last ${args.days} days hold no banbet comment at all.`);
  }

  // ── The gap, stated plainly ───────────────────────────────────────────────
  console.log("\n── CONTINUITY ──");
  const gaps = await prisma.$queryRaw<{ gap_start: Date; gap_end: Date; gap_days: number }[]>`
    WITH ordered AS (
      SELECT posted_at,
             lag(posted_at) OVER (ORDER BY posted_at) AS prev
        FROM social_comments
       WHERE body ILIKE '%banbet%'
    )
    SELECT prev                                           AS gap_start,
           posted_at                                      AS gap_end,
           EXTRACT(EPOCH FROM (posted_at - prev)) / 86400 AS gap_days
      FROM ordered
     WHERE prev IS NOT NULL
       AND posted_at - prev > interval '2 days'
     ORDER BY 3 DESC
     LIMIT 10`;
  if (gaps.length === 0) console.log("  No gap longer than 2 days. Coverage is continuous.");
  for (const g of gaps) {
    console.log(
      `  GAP ${Number(g.gap_days).toFixed(1)} days: ` +
        `${g.gap_start.toISOString().slice(0, 16)} -> ${g.gap_end.toISOString().slice(0, 16)}`,
    );
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("coverage report failed:", err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
