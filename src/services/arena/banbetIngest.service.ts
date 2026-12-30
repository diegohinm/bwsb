import { prisma } from "../../lib/prisma.js";
import { hashAuthor } from "../../repositories/redditContent.repository.js";
import {
  BANBET_BOT_AUTHOR,
  isBanbetProtocolMessage,
  isBanbetActiveStatusMessage,
  isBanbetErrorMessage,
  isBanbetStatusMessage,
  parseBanbetCreated,
  parseBanbetResult,
  parseDuration,
  realizedReturnPercent,
} from "../wsb/banbetBotParser.service.js";
import {
  isUnresolvedBettor,
  LEGACY_UNKNOWN_BETTOR,
  UNRESOLVED_BETTOR_PREFIX,
  unresolvedBettorKey,
} from "../wsb/banbetParentRecovery.service.js";
import { SCORE_VERSION } from "./banbetScore.config.js";
import { calculateBanbetScore } from "./banbetScore.service.js";
import { wallClockInZone, zonedTimeToUtc } from "./yoloPeriods.js";

/**
 * BANBET INGESTION FROM THE BOT'S OWN RECORD.
 *
 * WHY THIS EXISTS BESIDE THE TEXT EXTRACTOR. The extractor guesses bets out of
 * prose — "NVDA hits 150 by Friday" — and cannot know the entry price, cannot
 * know whether r/wallstreetbets' bot ever accepted the wager, and cannot know
 * how it ended. Everything it produces is a CANDIDATE. The bot publishes all
 * of those facts explicitly, so parsing the bot turns a scoreboard built on
 * inference into one built on record, and only records reach the leaderboard.
 *
 * NO EXTRA PROVIDER COST. The bot's comments are already in `social_comments`,
 * arriving on the same r/wallstreetbets stream everything else uses. This reads
 * stored rows; it never polls Reddit for banbets specifically.
 *
 * MATCHING, in the order the evidence deserves:
 *
 *   1. REPLY STRUCTURE. A "Created" message replies to the `!banbet` command,
 *      so the command's comment id ties the bet to its author's own comment.
 *   2. THE BOT'S OWN FIELDS. A result message republishes ticker, entry and
 *      target, which identify the bet it settles.
 *   3. USER + TICKER + ENTRY + WINDOW, and only together.
 *
 * Never user + ticker alone: the same person bets the same ticker repeatedly,
 * and collapsing those would merge distinct calls into one invented record.
 */

/**
 * THE BOT'S IDENTITY, in the one format this database actually stores.
 *
 * Derived with the pipeline's own `hashAuthor`, so it is correct by
 * construction instead of by coincidence. Verified against live data: this
 * evaluates to the single author hash behind every banbet message stored in
 * r/wallstreetbets.
 *
 * It replaces an empty `BOT_AUTHOR_HASHES` set that nothing ever read, next to
 * a local hash function whose output could not match a stored value — so bot
 * identity was, in effect, unimplemented.
 */
const BANBET_BOT_AUTHOR_HASH = hashAuthor(BANBET_BOT_AUTHOR);

/**
 * A bettor's identity, in the SAME format as every other author in this
 * database.
 *
 * Why that matters beyond tidiness: the leaderboard groups on this value. When
 * confirmation wrote the pipeline's `anon_…` hash and resolution wrote a bare
 * 64-character one, a single trader's open and settled bets grouped as two
 * different people.
 */
function authorHashFor(username: string): string {
  return hashAuthor(username.trim().replace(/^\/?u\//i, ""));
}

/**
 * The old shared sentinel for a bet whose parent comment was never collected.
 *
 * KEPT ONLY TO RECOGNISE EXISTING ROWS. New confirmations get a key of their
 * own from `unresolvedBettorKey`, because one shared placeholder made a GROUP
 * BY sweep hundreds of unrelated people into a single fictional trader with a
 * combined win-loss record. Distinct keys keep them countable and separable,
 * and the read layer excludes both forms by prefix.
 */
const UNKNOWN_BETTOR = LEGACY_UNKNOWN_BETTOR;


const MONTH_ABBR = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];

/** Index matches Date.getUTCDay(): 0 = Sunday. */
const WEEKDAY_ABBR = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** `4`, `32`, `"PM"` → 24-hour time. */
function clock12(rawHour: string, rawMinute: string, meridiem: string): {
  hour: number;
  minute: number;
} {
  const hour = (Number(rawHour) % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0);
  return { hour, minute: Number(rawMinute) };
}

/**
 * The next time a New York wall clock reads this weekday and time, after
 * `postedAt`.
 *
 * STRICTLY AFTER, which is what makes the same-weekday case right: a bet placed
 * on a Tuesday afternoon with a "Tue 4:00 PM" deadline is a seven-day bet, not
 * a bet that expired the instant it was made. The walk runs to offset 7 so that
 * case resolves to the following week rather than failing.
 */
function nextWeekdayAt(
  targetWeekday: number,
  hour: number,
  minute: number,
  postedAt: Date,
): Date | null {
  const w = wallClockInZone(postedAt);
  for (let offset = 0; offset <= 7; offset += 1) {
    // Day overflow is normalized by Date.UTC, so "Dec 1 + 5" crosses the month
    // without any calendar arithmetic here.
    const weekday = new Date(Date.UTC(w.year, w.month - 1, w.day + offset)).getUTCDay();
    if (weekday !== targetWeekday) continue;
    const candidate = zonedTimeToUtc(w.year, w.month, w.day + offset, hour, minute);
    if (candidate.getTime() > postedAt.getTime()) return candidate;
  }
  return null;
}

/**
 * The bot's deadline, in the THREE shapes it actually publishes.
 *
 *   1. `"Fri 4:32 PM ET"`            weekday + time + zone label
 *   2. `"Mon, Dec 14, 12:46 PM ET"`  weekday + month + day + time
 *      `"Sep 28, 11:30 PM"`          …and the same thing without the weekday
 *   3. `"3d"`                        a bare duration
 *
 * WHICH ONE THE BOT PICKS DEPENDS ON THE HORIZON: a bet resolving within the
 * week gets form 1, one further out gets form 2 with the weekday in front. Only
 * the undecorated variant of form 2 was ever recognised, which is why BOTH live
 * shapes failed.
 *
 * FORM 1 IS WHY REAL BANBETS WERE NEVER STORED. Only form 2 was recognised, so
 * every live confirmation returned null here, the ingestion skipped the row
 * rather than inventing an expiry, and with no confirmed bet on record every
 * subsequent "BanBet Won/Lost" message had nothing to match against. The result
 * was a pipeline reporting success with zero rows written. Form 1 is what
 * r/wallstreetbets' bot writes today; form 2 is kept because older stored
 * messages use it and a backfill must still read them.
 *
 * READ AS AMERICA/NEW_YORK. Previously an assumption; the bot's own "ET" suffix
 * now confirms it. The label is stripped rather than parsed: Eastern is the zone
 * the Arena already computes in, so EST/EDT is a DST question that
 * `zonedTimeToUtc` already answers from the date.
 *
 * Form 2 keeps its year-rollover guard: a "Jan 3" deadline on a message posted
 * in late December belongs to the next year, and without that check every New
 * Year banbet would be recorded as having expired eleven months before it was
 * placed.
 */
export function parseBotDeadline(raw: string, postedAt: Date): Date | null {
  const text = raw.trim().replace(/\s+(?:ET|ET\.|EST|EDT)\s*$/i, "").trim();

  // ── Form 1: weekday + time. Has no comma, which is what separates it from
  // the dated form below; no weekday abbreviation is also a month abbreviation.
  const weekly = /^([A-Za-z]{3,9})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text);
  if (weekly) {
    const weekday = WEEKDAY_ABBR.indexOf(weekly[1]!.slice(0, 3).toLowerCase());
    if (weekday >= 0) {
      const { hour, minute } = clock12(weekly[2]!, weekly[3]!, weekly[4]!);
      return nextWeekdayAt(weekday, hour, minute, postedAt);
    }
  }

  // ── Form 2: month + day + time, with an OPTIONAL weekday in front. The
  // weekday is redundant once the date is known, so it is matched and dropped
  // rather than cross-checked; if the bot ever contradicts itself the date wins.
  const dated =
    /^(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(
      text,
    );
  if (dated) {
    const month = MONTH_ABBR.indexOf(dated[1]!.toLowerCase()) + 1;
    if (month > 0) {
      const day = Number(dated[2]);
      const { hour, minute } = clock12(dated[3]!, dated[4]!, dated[5]!);
      const postedYear = wallClockInZone(postedAt).year;
      let candidate = zonedTimeToUtc(postedYear, month, day, hour, minute);
      // A deadline cannot precede the bet by months; that is a year boundary.
      if (candidate.getTime() < postedAt.getTime() - 30 * 86_400_000) {
        candidate = zonedTimeToUtc(postedYear + 1, month, day, hour, minute);
      }
      return candidate.getTime() > postedAt.getTime() ? candidate : null;
    }
  }

  // ── Form 3: a bare duration. Read from the ORIGINAL string, since stripping
  // a zone label could not have helped and "3d" has none to strip.
  const duration = parseDuration(raw);
  return duration === null ? null : new Date(postedAt.getTime() + duration);
}

/**
 * What one run did, in enough detail to tell the four failure modes apart:
 * nothing arrived / it arrived and would not parse / it parsed and would not
 * match / it matched and the write failed.
 */
export interface BanbetIngestResult {
  commentsScanned: number;
  botMessagesDetected: number;
  /** Bot-SHAPED messages written by somebody who is not the bot. */
  botIdentityRejected: number;
  createdMessagesDetected: number;
  createdMessagesParsed: number;
  resultMessagesDetected: number;
  resultMessagesParsed: number;
  statusMessagesDetected: number;
  errorMessagesDetected: number;
  /**
   * Messages that carry a banbet signal and still could not be read. Always
   * worth a look: the bot has changed its published format four times.
   */
  parseFailures: number;
  /** Messages from the same account that are not banbets at all. Expected. */
  nonProtocolMessages: number;
  /** Confirmations whose deadline could not be read — see parseBotDeadline. */
  invalidDeadlines: number;
  /** Confirmations with no Reddit publication time — never dated by fetch time. */
  missingPublishedAt: number;
  newConfirmedBanbets: number;
  existingConfirmedBanbets: number;
  resolvedWon: number;
  resolvedLost: number;
  resolvedExpired: number;
  /** Outcomes already applied on an earlier run. Expected, not a problem. */
  duplicateMessages: number;
  /** Outcomes with no bet to attach to — retried on every later run. */
  unmatchedResults: number;
  /** Outcomes matching more than one bet. Never guessed at. */
  ambiguousResults: number;
  /** Settled by the bettor's own handle — the strongest evidence available. */
  matchedByIdentity: number;
  /** Settled on published terms alone, over a bet whose bettor was unknown. */
  matchedByTermsOnly: number;
  /** Live bets on identical terms held by a different, KNOWN trader. Refused. */
  identityConflictsRejected: number;
  /** Resolved records rebuilt from an outcome whose confirmation is lost. */
  historicalBanbetsRecovered: number;
  /** Reconstructed records whose real confirmation later turned up. */
  mergedHistoricalRecords: number;
  /** Confirmed bets moved past their deadline to await the bot's verdict. */
  movedToAwaitingOutcome: number;
  scoresCalculated: number;
  /** Resolved bets the record cannot score — a win with no published duration. */
  scoresUnavailable: number;
  databaseErrors: number;
  oldestProcessedCommentAt: string | null;
  latestProcessedCommentAt: string | null;
  checkpointBefore: string | null;
  checkpointAfter: string | null;
  /** The page was full — run again to continue through the backlog. */
  hasMore: boolean;
  durationMs: number;
  /** True when this run deliberately wrote nothing. */
  dryRun: boolean;
  /** Kept so existing dashboards reading these two names keep working. */
  createdMessagesSeen: number;
  resultMessagesSeen: number;
  confirmed: number;
  resolved: number;
}

interface CommentRow {
  externalId: string;
  body: string | null;
  postedAt: Date | null;
  fetchedAt: Date;
  parentCommentId: string | null;
  postExternalId: string | null;
  url: string | null;
  subreddit: string | null;
  authorHash: string | null;
}

/** The community the protocol runs in. */
const BANBET_SUBREDDIT = "wallstreetbets";

/**
 * Read the bot's OWN messages out of stored comments.
 *
 * IDENTIFIED BY AUTHOR, NOT BY SHAPE. The previous version matched
 * `body contains "BanBet Created"` and trusted whatever it found, which meant
 * any redditor could mint a leaderboard record by pasting the bot's Markdown
 * table — and a leaderboard anyone can write to is not a leaderboard. The
 * pipeline's `hashAuthor` is reused verbatim rather than reimplemented, because
 * it is the function that produced the stored values: it is a TRUNCATED,
 * prefixed hash of the RAW handle (`anon_` + 12 hex), and this module's own
 * earlier `sha256(username.toLowerCase())` could never have matched one.
 *
 * ASCENDING BY INGESTION TIME, not by posting time. A comment archived days
 * late arrives with an old `posted_at` and a current `fetched_at`; ordering by
 * the former would bury it below rows already processed and it would never be
 * seen. Ordering by the latter means "new to us", which is what the scan needs.
 *
 * Bounded by `limit`, and selective enough to stay cheap: the author predicate
 * uses an existing index, so this is a dozen rows out of the comment table
 * rather than a text scan over all of it.
 */
/**
 * THE PROCESSING CHECKPOINT, and why the scan needs one.
 *
 * The query below is ordered by ingestion time ASCENDING and bounded by
 * `limit`. Without a watermark that is a trap rather than a bound: once the
 * bot's stored history exceeds one page, every run re-reads the SAME oldest
 * page for ever and nothing newer is ever seen. With twelve stored comments it
 * looked like it worked; after a historical backfill brought in three thousand
 * it stopped processing anything new, silently, while still reporting success.
 *
 * Kept in `reddit_ingestion_cursors` under `content_type = 'BANBET_INGEST'`,
 * which the unique key holds apart from both the general `COMMENTS` cursor and
 * the bot stream's own `BANBET_BOT` one. Three streams, three positions, and
 * none of them can drag another backwards.
 */
const INGEST_CURSOR_CONTENT_TYPE = "BANBET_INGEST";

/**
 * Rewind applied before resuming.
 *
 * Rows that arrive in one batch share a `fetched_at` almost exactly, so
 * resuming at the precise watermark can step over siblings of the last row
 * processed. Re-reading a little is free — every write here is idempotent — and
 * a skipped confirmation is not something a later run would notice.
 */
const INGEST_OVERLAP_MS = 60_000;

async function readIngestCheckpoint(): Promise<Date | null> {
  const cursor = await prisma.redditIngestionCursor.findFirst({
    where: {
      provider: "arctic_shift",
      subreddit: BANBET_SUBREDDIT,
      contentType: INGEST_CURSOR_CONTENT_TYPE,
      threadId: "",
    },
    select: { lastCreatedAt: true },
  });
  return cursor?.lastCreatedAt ?? null;
}

async function writeIngestCheckpoint(at: Date, lastExternalId: string | null): Promise<void> {
  await prisma.redditIngestionCursor.upsert({
    where: {
      provider_subreddit_contentType_threadId: {
        provider: "arctic_shift",
        subreddit: BANBET_SUBREDDIT,
        contentType: INGEST_CURSOR_CONTENT_TYPE,
        threadId: "",
      },
    },
    create: {
      provider: "arctic_shift",
      subreddit: BANBET_SUBREDDIT,
      contentType: INGEST_CURSOR_CONTENT_TYPE,
      threadId: "",
      lastCreatedAt: at,
      lastExternalId,
      lastSuccessfulSyncAt: new Date(),
    },
    update: { lastCreatedAt: at, lastExternalId, lastSuccessfulSyncAt: new Date() },
  });
}

async function botMessages(
  limit: number,
  from?: Date | undefined,
  to?: Date | undefined,
  since?: Date | undefined,
): Promise<CommentRow[]> {
  return prisma.socialComments.findMany({
    where: {
      authorHash: BANBET_BOT_AUTHOR_HASH,
      subreddit: BANBET_SUBREDDIT,
      ...(from || to
        ? { postedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }
        : {}),
      ...(since ? { fetchedAt: { gte: since } } : {}),
    },
    orderBy: [{ fetchedAt: "asc" }, { externalId: "asc" }],
    take: limit,
    select: {
      externalId: true,
      body: true,
      postedAt: true,
      fetchedAt: true,
      parentCommentId: true,
      postExternalId: true,
      url: true,
      subreddit: true,
      authorHash: true,
    },
  });
}

/**
 * Verdicts the pipeline has never managed to apply to a bet.
 *
 * The anti-join is on `outcome_comment_id`, which is the same column phase 2
 * writes and the same one its idempotency check reads -- so a message is in
 * this set precisely when no bet on record claims it. Oldest first, because an
 * early verdict is the one most likely to have a confirmation that only a later
 * backfill supplied.
 */
async function unmatchedOutcomeMessages(limit: number): Promise<CommentRow[]> {
  return prisma.$queryRaw<CommentRow[]>`
    SELECT c.external_id       AS "externalId",
           c.body,
           c.posted_at         AS "postedAt",
           c.fetched_at        AS "fetchedAt",
           c.parent_comment_id AS "parentCommentId",
           c.post_external_id  AS "postExternalId",
           c.url,
           c.subreddit,
           c.author_hash       AS "authorHash"
      FROM social_comments c
      LEFT JOIN wsb_banbets b ON b.outcome_comment_id = c.external_id
     WHERE c.author_hash = ${BANBET_BOT_AUTHOR_HASH}
       AND c.subreddit = ${BANBET_SUBREDDIT}
       AND b.id IS NULL
       AND c.body LIKE '%BanBet%'
       AND (c.body LIKE '%Won%' OR c.body LIKE '%Lost%' OR c.body LIKE '%Expired%')
     ORDER BY c.posted_at ASC
     LIMIT ${limit}`;
}

/**
 * Bot-shaped messages NOT written by the bot.
 *
 * Counted rather than ingested. A non-zero value means somebody is imitating
 * the protocol, which is worth knowing and must never reach the board.
 */
async function countImpostors(): Promise<number> {
  return prisma.socialComments.count({
    where: {
      subreddit: BANBET_SUBREDDIT,
      authorHash: { not: BANBET_BOT_AUTHOR_HASH },
      OR: [
        { body: { contains: "BanBet Created", mode: "insensitive" } },
        { body: { contains: "BanBet Won", mode: "insensitive" } },
        { body: { contains: "BanBet Lost", mode: "insensitive" } },
        { body: { contains: "BanBet Expired", mode: "insensitive" } },
      ],
    },
  });
}

/**
 * Turn the bot's record into confirmed banbets.
 *
 * Idempotent: keyed on the bot comment's own id, so a re-run over an
 * overlapping window updates rather than duplicates.
 */
export interface BanbetIngestOptions {
  /** Bot messages read per run. Bounded so one run's cost is knowable. */
  limit?: number;
  /**
   * Parse, match and report, but write NOTHING. The same code path as a real
   * run — deliberately, so a dry run cannot disagree with what the write would
   * do. Confirmations this run would create are held in memory so an outcome
   * arriving in the same batch still reports as resolvable.
   */
  dryRun?: boolean;
  /** Restrict to messages posted in a window, for a targeted backfill. */
  from?: Date;
  to?: Date;
  /**
   * RECONCILIATION MODE: ignore the processing checkpoint and re-examine only
   * the verdicts that have never been applied to a bet.
   *
   * WHY THIS IS NEEDED AND NOT A LUXURY. Routine processing walks forward from
   * a checkpoint, which is what stops it re-reading the whole corpus every
   * minute. But a verdict read BEFORE its confirmation was collected has
   * nothing to settle, and the checkpoint then moves past it for good. When a
   * deeper backfill later supplies that confirmation, the verdict sitting in
   * the corpus is never reconsidered: the bet stays `awaiting_outcome` for ever
   * while the message that resolves it is already in the database.
   *
   * This mode selects exactly those messages -- outcome-shaped, parsed, and
   * absent from `outcome_comment_id` -- and runs them through the same phase 2
   * as everything else. Bounded by `limit`, and it never advances the
   * checkpoint, because it is not a walk.
   */
  reconcileUnmatched?: boolean;
}

/** A confirmation a dry run would have written. */
interface PendingBet {
  ticker: string;
  entryPrice: number;
  targetPrice: number;
}

export async function ingestBanbetsFromBot(
  options: BanbetIngestOptions = {},
): Promise<BanbetIngestResult> {
  const { limit = 1000, dryRun = false, from, to, reconcileUnmatched = false } = options;
  const startedAt = Date.now();
  const r = emptyResult();
  r.dryRun = dryRun;
  /** Confirmations created in THIS run — only consulted on a dry run. */
  const pending: PendingBet[] = [];

  // An explicit --from targets a window deliberately and must not be clipped
  // by where routine processing happens to have reached.
  const targeted = Boolean(from || to) || reconcileUnmatched;
  const checkpoint = targeted ? null : await readIngestCheckpoint();
  r.checkpointBefore = checkpoint?.toISOString() ?? null;
  r.checkpointAfter = r.checkpointBefore;

  const rows = reconcileUnmatched
    ? await unmatchedOutcomeMessages(limit)
    : await botMessages(
        limit,
        from,
        to,
        checkpoint ? new Date(checkpoint.getTime() - INGEST_OVERLAP_MS) : undefined,
      );
  r.hasMore = rows.length === limit;
  /** The newest ingestion time this run actually got through. */
  const watermark = rows.reduce<Date | null>(
    (max, row) => (max === null || row.fetchedAt > max ? row.fetchedAt : max),
    null,
  );
  r.commentsScanned = rows.length;
  r.botMessagesDetected = rows.length;
  r.botIdentityRejected = await countImpostors();

  // ONE PASS, CLASSIFYING EACH MESSAGE ONCE. The previous version ran two
  // queries whose filters overlapped — "BanBet" AND ("Won" OR "Lost") also
  // matched a Created message mentioning a win record — and neither of them
  // matched "BanBet Expired" at all, although the parser has always accepted
  // it. Classifying by what the parsers return removes both problems.
  const confirmations: { row: CommentRow; parsed: NonNullable<ReturnType<typeof parseBanbetCreated>> }[] = [];
  const outcomes: { row: CommentRow; parsed: NonNullable<ReturnType<typeof parseBanbetResult>> }[] = [];

  for (const row of rows) {
    if (row.postedAt) {
      const iso = row.postedAt.toISOString();
      if (r.oldestProcessedCommentAt === null || iso < r.oldestProcessedCommentAt) {
        r.oldestProcessedCommentAt = iso;
      }
      if (r.latestProcessedCommentAt === null || iso > r.latestProcessedCommentAt) {
        r.latestProcessedCommentAt = iso;
      }
    }

    const created = parseBanbetCreated(row.body);
    if (created) {
      r.createdMessagesDetected += 1;
      r.createdMessagesParsed += 1;
      confirmations.push({ row, parsed: created });
      continue;
    }
    const outcome = parseBanbetResult(row.body);
    if (outcome) {
      r.resultMessagesDetected += 1;
      r.resultMessagesParsed += 1;
      outcomes.push({ row, parsed: outcome });
      continue;
    }
    // Recognised, and correctly a non-bet.
    if (isBanbetStatusMessage(row.body) || isBanbetActiveStatusMessage(row.body)) {
      r.statusMessagesDetected += 1;
      continue;
    }
    if (isBanbetErrorMessage(row.body)) {
      // A REJECTED COMMAND. The bot refused it, so no bet exists and none is
      // created — the whole reason rejections are recognised explicitly.
      r.errorMessagesDetected += 1;
      continue;
    }
    // Shaped like a bet but unreadable: the one case worth an operator's time.
    if (/BanBet\s+(Created|Won|Lost|Expired)/i.test(row.body ?? "")) {
      r.parseFailures += 1;
      console.warn(
        `[banbet-ingest] bot message did not parse: ${row.externalId} ` +
          `(${(row.body ?? "").replace(/\s+/g, " ").slice(0, 120)})`,
      );
    } else if (isBanbetProtocolMessage(row.body)) {
      // In scope for the protocol, and still unreadable. Worth an operator's
      // time; the id is logged above for the Created/Won/Lost/Expired shapes.
      r.parseFailures += 1;
    } else {
      // NOT A BANBET AT ALL. The same account publishes position-verification
      // cards and ordinary comments; counting those as failures kept the
      // metric permanently non-zero and so permanently ignored.
      r.nonProtocolMessages += 1;
    }
  }

  // ── Phase 1: confirmations ──────────────────────────────────────────────
  for (const { row, parsed } of confirmations) {
    // THE BET'S TIME IS THE BOT'S PUBLICATION TIME, never our fetch time. The
    // feed orders by it and the deadline ("Fri 4:00 PM") is resolved relative
    // to it, so a confirmation with no Reddit posted_at was previously dated by
    // when WE stored it — an insertion time passed off as a publication time,
    // and a deadline computed from it. Skipped and counted, like an unreadable
    // deadline; the stored comment is untouched and no bet is given a guessed
    // time. (2026-12-22: 0 of 906 confirmed rows had been dated this way.)
    if (!row.postedAt) {
      r.missingPublishedAt += 1;
      console.warn(
        `[banbet-ingest] confirmation ${row.externalId} has no Reddit publication time; skipped`,
      );
      continue;
    }
    const createdAt = row.postedAt;
    const expiresAt = parseBotDeadline(parsed.expiresAtRaw, createdAt);
    if (expiresAt === null) {
      // No deadline, no falsifiable bet. Skipped rather than given an invented
      // expiry — a bet with a guessed horizon scores against a claim nobody
      // made. Counted, because this silently discarded every live confirmation
      // for as long as the bot's deadline format went unrecognised.
      r.invalidDeadlines += 1;
      console.warn(
        `[banbet-ingest] unreadable deadline ${JSON.stringify(parsed.expiresAtRaw)} ` +
          `on ${row.externalId}; confirmation skipped`,
      );
      continue;
    }

    const externalId = `banbet-bot:${row.externalId}`;
    // WHOSE BET IT IS. The "Created" message replies to the author's own
    // `!banbet` command, so the bettor is that parent comment's author.
    const parentAuthor = row.parentCommentId
      ? await prisma.socialComments.findUnique({
          where: { externalId: row.parentCommentId },
          select: { authorHash: true },
        })
      : null;
    // A KEY OF ITS OWN WHEN THE BETTOR IS UNKNOWN. The parent comment carries
    // the wager and therefore the bettor; when it was never collected, this bet
    // gets an identity nobody else shares, derived from the bot's comment id so
    // it is stable across runs. `banbetParentRecovery` can fill it in later,
    // and the read layer never ranks a key with this prefix.
    const usernameHash =
      parentAuthor?.authorHash && !isUnresolvedBettor(parentAuthor.authorHash)
        ? parentAuthor.authorHash
        : unresolvedBettorKey(row.externalId);

    try {
      const existing = await prisma.wsbBanbets.findUnique({
        where: { externalId },
        select: { id: true },
      });

      // MERGING, when the outcome got here first.
      //
      // A historical record created from an outcome message alone carries an
      // ESTIMATED creation time (resolution minus the bot's reported duration).
      // If the original confirmation turns up afterwards — a later backfill
      // reaching further back — it holds the authoritative creation time and
      // the bettor's own comment id. Inserting it as a new row would give one
      // wager two records and count it twice on the leaderboard, so the
      // evidence is merged into the row that already exists.
      //
      // AND IT MUST BE THE SAME PERSON'S BET. A reconstructed record carries
      // the handle the bot published with the verdict; this confirmation
      // carries whatever the parent comment gave us. When BOTH are known they
      // have to agree, or the merge would fold one trader's confirmation into
      // another trader's settled record. When this confirmation's bettor is
      // unknown, the terms are all the evidence there is and they are used as
      // before.
      const reconstructed = existing
        ? null
        : await prisma.wsbBanbets.findFirst({
            where: {
              ticker: parsed.ticker,
              entryPrice: parsed.entryPrice,
              targetPrice: parsed.targetPrice,
              side: parsed.side,
              confirmation: "confirmed",
              createdAtEstimated: true,
              ...(isUnresolvedBettor(usernameHash) ? {} : { usernameHash }),
            },
            orderBy: { resolvedAt: "desc" },
            select: { id: true, status: true },
          });

      if (dryRun) {
        if (existing || reconstructed) r.existingConfirmedBanbets += 1;
        else {
          r.newConfirmedBanbets += 1;
          pending.push({
            ticker: parsed.ticker,
            entryPrice: parsed.entryPrice,
            targetPrice: parsed.targetPrice,
          });
        }
        continue;
      }

      if (reconstructed) {
        await prisma.wsbBanbets.update({
          where: { id: reconstructed.id },
          data: {
            // The authoritative timestamps replace the estimates, and the flag
            // comes down because they are now observed rather than derived.
            externalId,
            createdAt,
            expiresAt,
            createdAtEstimated: false,
            botReplyCommentId: row.externalId,
            redditCommentId: row.parentCommentId,
            redditPostId: row.postExternalId,
            sourceUrl: row.url,
            // THE STATUS IS NOT TOUCHED. This bet is already settled by the
            // bot's own verdict; a confirmation is the START of a bet and can
            // never reopen one. Nor is the score recomputed — the inputs it
            // was built from have not changed.
          },
        });
        r.mergedHistoricalRecords += 1;
        r.existingConfirmedBanbets += 1;
        continue;
      }

      await prisma.wsbBanbets.upsert({
        where: { externalId },
        create: {
          externalId,
          usernameHash,
          ticker: parsed.ticker,
          operator: parsed.side === "bull" ? "gte" : "lte",
          targetPrice: parsed.targetPrice,
          entryPrice: parsed.entryPrice,
          side: parsed.side,
          status: "open",
          // THE POINT OF THIS MODULE: the bot said so, so it is a record.
          confirmation: "confirmed",
          botReplyCommentId: row.externalId,
          redditCommentId: row.parentCommentId,
          redditPostId: row.postExternalId,
          subreddit: row.subreddit ?? BANBET_SUBREDDIT,
          sourceUrl: row.url,
          createdAt,
          expiresAt,
          source: "banbet_bot",
          provider: "arctic_shift",
          isMock: false,
        },
        // NO LIFECYCLE FIELD HERE, deliberately. A Created message is immutable
        // history; re-reading it must never move an already-settled bet back to
        // open. `status`, `resultPct` and `resolvedAt` belong to phase 2 alone.
        update: {
          entryPrice: parsed.entryPrice,
          confirmation: "confirmed",
          botReplyCommentId: row.externalId,
          redditCommentId: row.parentCommentId,
        },
      });

      if (existing) r.existingConfirmedBanbets += 1;
      else r.newConfirmedBanbets += 1;
    } catch (err) {
      // One bad row must not abandon the rest of the run, and it must not be
      // reported as success either.
      r.databaseErrors += 1;
      console.error(`[banbet-ingest] write failed for ${row.externalId}:`, err);
    }
  }

  // ── Phase 2: outcomes ───────────────────────────────────────────────────
  for (const { row, parsed } of outcomes) {
    const resolvedAt = row.postedAt ?? row.fetchedAt;
    const ranMs = parseDuration(parsed.durationRaw);

    // THE BET THIS SETTLES, identified by every field the bot republishes:
    // ticker, ENTRY and TARGET together, inside a window that contains the
    // creation. Target was missing before, which is exactly the case the two
    // of them disambiguate: two traders long the same ticker from the same
    // entry to DIFFERENT targets produced two matches, and the run then gave
    // up on both rather than settling either.
    const terms = {
      ticker: parsed.ticker,
      confirmation: "confirmed",
      entryPrice: parsed.entryPrice,
      targetPrice: parsed.targetPrice,
      // DIRECTION TOO. Entry and target usually imply it, but a bet whose
      // target sits the other side of entry from its recorded side is not this
      // bet, and letting the pair stand in for the claim leaves that case to
      // luck.
      side: parsed.side,
    } as const;
    const window =
      ranMs === null
        ? {}
        : {
            createdAt: {
              lte: resolvedAt,
              // A day of slack: the bot's "Time" column is rounded.
              gte: new Date(resolvedAt.getTime() - ranMs - 86_400_000),
            },
          };

    // THE SCORE, computed once from the bot's own published figures. Pure
    // arithmetic over entry, target and elapsed time — no market data, no
    // clock, so it is reproducible from the stored row alone.
    const scored = calculateBanbetScore({
      entryPrice: parsed.entryPrice,
      targetPrice: parsed.targetPrice,
      outcome: parsed.outcome,
      durationSeconds: parsed.durationSeconds,
    });
    if (scored === null) r.scoresUnavailable += 1;
    else r.scoresCalculated += 1;

    /** Everything a verdict establishes, whether it lands on an existing bet or a new one. */
    const verdict = {
      status: parsed.outcome,
      resolvedAt,
      outcomeCommentId: row.externalId,
      // The verdict's permalink travels with the record: the comment itself
      // expires with the rest of the Reddit content (rolling retention).
      outcomeUrl: row.url ?? null,
      // THE BOT'S `Move` IS THE TARGET MOVE, NOT A REALIZED RETURN. They
      // coincide for a win — the bet resolves because the target was reached —
      // and for a loss the bot never publishes the price at expiry, so the
      // realized return is unknown. Storing the target move anyway recorded a
      // +21.3% "return" on a bet that LOST, and that fed the average return.
      resultPct: realizedReturnPercent(parsed.outcome, parsed.targetMovePct),
      reportedMovePct: parsed.reportedMovePct,
      targetMove: parsed.targetMovePct,
      durationSeconds: parsed.durationSeconds,
      durationPrecision: parsed.durationPrecision,
      scoreDelta: scored?.score ?? null,
      magnitudeFactor: scored?.magnitudeFactor ?? null,
      speedFactor: scored?.speedFactor ?? null,
      // is what lets a rescore select only rows it has not examined.
      scoringVersion: String(SCORE_VERSION),
      // The bot republishes the handle in its outcome message; it is part of
      // the scoreboard's own published content, not a recovered author field.
      displayUsername: parsed.username,
      // AND it is the identity the board groups on. The comment-thread hash
      // from phase 1 cannot tie a user's bets together across threads; the
      // published handle can, which is what makes a record a record.
      usernameHash: authorHashFor(parsed.username),
      // THE OFFICIAL ACCUMULATED RECORD, as a snapshot of this moment. Not
      // added to anything: "16W - 2L" is the user's whole history, so summing
      // it across outcome messages would invent hundreds of bets.
      ...(parsed.record
        ? {
            botReportedWins: parsed.record.wins,
            botReportedLosses: parsed.record.losses,
            botReportedWinRate: parsed.record.winRatePercent,
            botRecordUpdatedAt: resolvedAt,
            botRecordSourceCommentId: row.externalId,
          }
        : {}),
    };

    try {
      // IDEMPOTENCY, keyed on the outcome comment itself. A replayed message
      // has already done its work; without this check it would be reported as
      // unmatched for ever, because the bet it settled is no longer open.
      const alreadyApplied = await prisma.wsbBanbets.findFirst({
        where: { outcomeCommentId: row.externalId },
        select: { id: true },
      });
      if (alreadyApplied) {
        r.duplicateMessages += 1;
        continue;
      }

      // ── WHICH BET THIS SETTLES ────────────────────────────────────────
      //
      // THE SCENARIO THAT DECIDES THE DESIGN. Two redditors both post
      // `!banbet TSLA +5% 1d` seconds apart. The bot confirms both at the same
      // entry, the same target, the same side, inside the same window — the
      // published terms are IDENTICAL. When one of them wins, the only thing
      // in the outcome message that separates the two is the handle.
      //
      // So identity is tried first and on its own. `awaiting_outcome` is
      // included because a bet past its deadline is exactly the one a verdict
      // is most likely to be about.
      const live = { status: { in: ["open", "awaiting_outcome"] } };
      const outcomeBettor = authorHashFor(parsed.username);

      let open = await prisma.wsbBanbets.findMany({
        where: { ...terms, ...window, ...live, usernameHash: outcomeBettor },
        orderBy: { createdAt: "desc" },
        take: 2,
        select: { id: true },
      });
      let evidence: "identity" | "terms" = "identity";

      if (open.length === 0) {
        // NO BET OF THIS USER'S ON RECORD. Fall back to the published terms —
        // but ONLY over bets whose bettor is still unknown. A bet already
        // attributed to somebody else cannot be settled by this person's
        // result, and silently taking it would move one trader's win onto
        // another trader's row.
        open = await prisma.wsbBanbets.findMany({
          where: {
            ...terms,
            ...window,
            ...live,
            OR: [
              { usernameHash: LEGACY_UNKNOWN_BETTOR },
              { usernameHash: { startsWith: UNRESOLVED_BETTOR_PREFIX } },
            ],
          },
          orderBy: { createdAt: "desc" },
          take: 2,
          select: { id: true },
        });
        evidence = "terms";

        if (open.length === 0) {
          // Is there a bet on these exact terms belonging to a DIFFERENT,
          // KNOWN trader? Then this outcome is not unmatched for want of
          // evidence — it is refused on the strength of it. Counted separately
          // so the distinction survives into the metrics.
          const conflicting = await prisma.wsbBanbets.count({
            where: { ...terms, ...window, ...live },
          });
          if (conflicting > 0) r.identityConflictsRejected += conflicting;
        }
      }

      if (open.length > 1) {
        // Never guessed at. Two live bets that match on everything published —
        // including, at this point, the handle — means the record itself cannot
        // say which one settled.
        r.ambiguousResults += 1;
        console.warn(
          `[banbet-ingest] ${parsed.outcome} ${parsed.ticker} matches ${open.length} live bets ` +
            `on ${evidence} evidence; left unresolved`,
        );
        continue;
      }
      if (open.length === 1) {
        if (evidence === "identity") r.matchedByIdentity += 1;
        else r.matchedByTermsOnly += 1;
      }

      if (open.length === 0) {
        // On a dry run the confirmation this settles may be one the same batch
        // would have created a moment ago, and it is not in the database to be
        // found. Consulting the in-memory list is what keeps a dry run's
        // numbers equal to the write's.
        if (dryRun) {
          const idx = pending.findIndex(
            (b) =>
              b.ticker === parsed.ticker &&
              b.entryPrice === parsed.entryPrice &&
              b.targetPrice === parsed.targetPrice,
          );
          if (idx >= 0) {
            pending.splice(idx, 1);
            if (parsed.outcome === "won") r.resolvedWon += 1;
            else if (parsed.outcome === "lost") r.resolvedLost += 1;
            else r.resolvedExpired += 1;
            continue;
          }
        }
        // ── HISTORICAL RECOVERY ───────────────────────────────────────────
        //
        // No bet to settle, because its "BanBet Created" message is older than
        // anything collected. The outcome message is nonetheless authoritative
        // and self-contained: the bot republishes the handle, the ticker, the
        // entry, the target, the elapsed time and the verdict. Discarding it
        // would throw away a real, published, scoreable result — and before
        // this, that is exactly what happened to every outcome whose
        // confirmation predated the archive.
        //
        // THE CREATION TIME IS AN ESTIMATE and is flagged as one. Resolution
        // minus the bot's reported duration is the best available reading, and
        // `createdAtEstimated` keeps it from ever being read as observed.
        if (dryRun) {
          r.historicalBanbetsRecovered += 1;
          if (parsed.outcome === "won") r.resolvedWon += 1;
          else if (parsed.outcome === "lost") r.resolvedLost += 1;
          else r.resolvedExpired += 1;
          continue;
        }

        const estimatedCreatedAt =
          parsed.durationSeconds === null
            ? resolvedAt
            : new Date(resolvedAt.getTime() - parsed.durationSeconds * 1000);

        await prisma.wsbBanbets.create({
          data: {
            // A namespace of its own, so a reconstructed record is never
            // confused with a confirmation-derived one.
            externalId: `banbet-outcome:${row.externalId}`,
            ticker: parsed.ticker,
            operator: parsed.side === "bull" ? "gte" : "lte",
            entryPrice: parsed.entryPrice,
            targetPrice: parsed.targetPrice,
            side: parsed.side,
            // The bot published a verdict, so this IS a record.
            confirmation: "confirmed",
            subreddit: row.subreddit ?? BANBET_SUBREDDIT,
            sourceUrl: row.url,
            redditPostId: row.postExternalId,
            createdAt: estimatedCreatedAt,
            createdAtEstimated: true,
            // It ended when the bot said it ended. There is no separate
            // deadline on record, and inventing one later than the
            // resolution would imply the bet was still running.
            expiresAt: resolvedAt,
            source: "banbet_bot_outcome",
            provider: "arctic_shift",
            isMock: false,
            ...verdict,
          },
        });

        r.historicalBanbetsRecovered += 1;
        if (parsed.outcome === "won") r.resolvedWon += 1;
        else if (parsed.outcome === "lost") r.resolvedLost += 1;
        else r.resolvedExpired += 1;
        continue;
      }

      if (dryRun) {
        if (parsed.outcome === "won") r.resolvedWon += 1;
        else if (parsed.outcome === "lost") r.resolvedLost += 1;
        else r.resolvedExpired += 1;
        continue;
      }

      await prisma.wsbBanbets.update({
        where: { id: open[0]!.id },
        data: verdict,
      });

      if (parsed.outcome === "won") r.resolvedWon += 1;
      else if (parsed.outcome === "lost") r.resolvedLost += 1;
      else r.resolvedExpired += 1;
    } catch (err) {
      r.databaseErrors += 1;
      console.error(`[banbet-ingest] resolution failed for ${row.externalId}:`, err);
    }
  }

  // ── Phase 3: the deadline transition ────────────────────────────────────
  //
  // A confirmed bet past its deadline is AWAITING the bot's verdict, which is
  // a different thing from both "still running" and "expired". Naming the
  // state is what keeps a missing outcome from being read as a defeat, and it
  // keeps such bets matchable: phase 2 looks for `open` OR `awaiting_outcome`,
  // so a verdict arriving a day late still lands.
  //
  // NOT a terminal status and NOT scored. Only the bot can end a bet.
  if (!dryRun) {
    try {
      const moved = await prisma.wsbBanbets.updateMany({
        where: {
          confirmation: "confirmed",
          status: "open",
          expiresAt: { lt: new Date() },
        },
        data: { status: "awaiting_outcome" },
      });
      r.movedToAwaitingOutcome = moved.count;
    } catch (err) {
      r.databaseErrors += 1;
      console.error("[banbet-ingest] awaiting-outcome transition failed:", err);
    }
  }

  // THE CHECKPOINT ADVANCES LAST, AND ONLY OVER CLEAN WORK. A run that hit a
  // write error leaves it where it was, so the rows it could not persist are
  // read again next time instead of being stepped over and lost.
  if (!dryRun && !targeted && watermark && r.databaseErrors === 0) {
    try {
      await writeIngestCheckpoint(watermark, r.latestProcessedCommentAt);
      r.checkpointAfter = watermark.toISOString();
    } catch (err) {
      r.databaseErrors += 1;
      console.error("[banbet-ingest] checkpoint write failed:", err);
    }
  }

  r.durationMs = Date.now() - startedAt;
  // Legacy aliases, so anything already reading these keeps working.
  r.createdMessagesSeen = r.createdMessagesParsed;
  r.resultMessagesSeen = r.resultMessagesParsed;
  r.confirmed = r.newConfirmedBanbets + r.existingConfirmedBanbets;
  r.resolved = r.resolvedWon + r.resolvedLost + r.resolvedExpired;
  return r;
}

function emptyResult(): BanbetIngestResult {
  return {
    commentsScanned: 0,
    botMessagesDetected: 0,
    botIdentityRejected: 0,
    createdMessagesDetected: 0,
    createdMessagesParsed: 0,
    resultMessagesDetected: 0,
    resultMessagesParsed: 0,
    statusMessagesDetected: 0,
    errorMessagesDetected: 0,
    parseFailures: 0,
    nonProtocolMessages: 0,
    invalidDeadlines: 0,
    missingPublishedAt: 0,
    newConfirmedBanbets: 0,
    existingConfirmedBanbets: 0,
    resolvedWon: 0,
    resolvedLost: 0,
    resolvedExpired: 0,
    duplicateMessages: 0,
    unmatchedResults: 0,
    ambiguousResults: 0,
    matchedByIdentity: 0,
    matchedByTermsOnly: 0,
    identityConflictsRejected: 0,
    historicalBanbetsRecovered: 0,
    mergedHistoricalRecords: 0,
    movedToAwaitingOutcome: 0,
    scoresCalculated: 0,
    scoresUnavailable: 0,
    databaseErrors: 0,
    oldestProcessedCommentAt: null,
    latestProcessedCommentAt: null,
    checkpointBefore: null,
    checkpointAfter: null,
    hasMore: false,
    durationMs: 0,
    dryRun: false,
    createdMessagesSeen: 0,
    resultMessagesSeen: 0,
    confirmed: 0,
    resolved: 0,
  };
}

export { authorHashFor, BANBET_BOT_AUTHOR_HASH, UNKNOWN_BETTOR };
