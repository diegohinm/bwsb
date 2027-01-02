import { env } from "../../config/env.js";
import { getRedditDataConfig } from "../../config/redditDataConfig.js";
import { prisma } from "../../lib/prisma.js";
import { hashAuthor } from "../../repositories/redditContent.repository.js";
import { planStream, type StreamPlan } from "../reddit/redditSourceRouter.js";
import { REDDIT_SOURCE_CATALOG, type RedditSourceId } from "../reddit/sources/catalog.js";
import {
  newRequestStats,
  parentCommentIdFrom,
  postIdFrom,
  searchComments,
  type ArcticShiftComment,
  type ArcticShiftRequestStats,
} from "./arcticShiftComments.client.js";

/**
 * THE BOT'S OWN COMMENT STREAM, straight from the free archive.
 *
 * WHY A DEDICATED STREAM. The general r/wallstreetbets comment sync collects
 * what the community is writing NOW, and its checkpoint only reaches back as
 * far as it has been running — six days, at the time of writing. The banbet
 * bot has been posting since June. Everything older than the general cursor is
 * invisible to it, so five months of published, settled, scoreable results sat
 * out of reach of a pipeline that was looking in the right table.
 *
 * Asking the archive for ONE AUTHOR is a different query with a different
 * reach, and it is the cheap one: Arctic Shift is free and the bot posts a
 * handful of comments a day, so the whole history is a few dozen requests.
 *
 * VALIDATED AGAINST THE LIVE API, not assumed:
 *   • /api/comments/search?author=…&subreddit=… returns `{ data: [...] }`
 *   • `limit` must be 1..100 — 250 is rejected with an explicit error
 *   • `sort=asc` with `after=<created_utc seconds>` pages forward, EXCLUSIVE
 *   • hammering it earns `422 Timeout. Maybe slow down a bit`, so requests are
 *     paced
 *
 * ITS CHECKPOINT IS ITS OWN. Stored in `reddit_ingestion_cursors` under
 * `content_type = 'BANBET_BOT'`, which the unique key keeps entirely separate
 * from the `COMMENTS` and `POSTS` cursors. Reusing one of those would drag the
 * general sync backwards through five months of archive and bill the metered
 * fallback for it.
 *
 * STORES COMMENTS, DECIDES NOTHING. Rows land in `social_comments` and
 * `banbetIngest` reads them from there, exactly as it reads the ones the
 * general sync collected — one parser, one ingestion path, two ways in.
 */

const BOT_CURSOR_CONTENT_TYPE = "BANBET_BOT";
const ARCTIC_SHIFT_PROVIDER = "arctic_shift";
/** The API's own ceiling. Asking for more is an error, not a slower request. */
const MAX_PAGE_SIZE = 100;

export interface BotStreamOptions {
  /** Oldest comment to ask for. Defaults to the stored checkpoint. */
  since?: Date;
  /** Stop once a page's comments pass this. */
  until?: Date;
  /** Rows per request, clamped to the API's 1..100. */
  pageSize?: number;
  /** Hard ceiling on requests, so one run's cost is knowable in advance. */
  maxPages?: number;
  /** Parse and count, write nothing. */
  dryRun?: boolean;
  /** Milliseconds between requests. Defaults to the Arctic Shift pacing. */
  requestDelayMs?: number;
}

export interface BotStreamResult {
  providerRequests: number;
  rowsReceived: number;
  newComments: number;
  duplicateComments: number;
  pages: number;
  oldestFetchedAt: string | null;
  newestFetchedAt: string | null;
  checkpointBefore: string | null;
  checkpointAfter: string | null;
  reachedEnd: boolean;
  dryRun: boolean;
  /** 422 "slow down" responses the client waited out rather than failing on. */
  providerThrottles: number;
  errors: string[];
}

const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : null;

/**
 * WHO COLLECTS THE BOT'S MESSAGES THIS TICK — decided by the provider manager.
 *
 * The author query below exists only on Arctic Shift. It used to run on every
 * tick whatever the archive's health, so during the outage that began
 * 2026-12-17 the banbet job failed every minute on the same HTTP 500 while the
 * subreddit-wide comment feed was being served by another provider.
 *
 * The bot's messages are ordinary comments in the subreddit. A provider that
 * serves the subreddit-wide feed (catalog: `banbetCommandDetection`) collects
 * them in the comment sync, and `banbetIngest` reads bot messages from
 * `social_comments` whatever their provider. So:
 *
 *   archive    Arctic Shift's circuit on the comment stream is CLOSED: the
 *              free author query runs, from its own checkpoint, as before.
 *   delegated  another provider serves the feed: no author query, and the
 *              checkpoint stays where it is, so once the archive is back the
 *              query resumes from it and fills the gap for free.
 *   paused     nothing can serve the feed: no request; the comment sync
 *              reports the pause and probes the archive on its own cadence.
 *
 * Pure: the plan is the one the comment sync reads from durable state.
 */
export type BotCollectionRoute =
  | { mode: "archive"; provider: "arctic_shift"; reason: string }
  | { mode: "delegated"; provider: RedditSourceId; reason: string }
  | { mode: "paused"; provider: null; reason: string };

export function routeBotCollection(plan: Pick<StreamPlan, "decision">): BotCollectionRoute {
  const archive = plan.decision.states.find((s) => s.id === ARCTIC_SHIFT_PROVIDER);
  if (archive?.state === "CLOSED") {
    return { mode: "archive", provider: "arctic_shift", reason: "arctic_shift serves the comment stream" };
  }
  const serving = plan.decision.serve;
  if (
    serving &&
    serving !== ARCTIC_SHIFT_PROVIDER &&
    REDDIT_SOURCE_CATALOG[serving].capabilities.banbetCommandDetection
  ) {
    return {
      mode: "delegated",
      provider: serving,
      reason: `arctic_shift ${archive?.state ?? "not in the chain"}; bot messages arrive in the ${serving} subreddit-wide comment feed`,
    };
  }
  return { mode: "paused", provider: null, reason: plan.decision.reason };
}

/** The route for this tick, from the same plan the comment sync follows. No network. */
export async function planBotCollection(): Promise<BotCollectionRoute> {
  const plan = await planStream(
    { community: env.WSB_BANBET_SUBREDDIT, stream: "COMMENTS", threadId: "" },
    { countProbe: false },
  );
  return routeBotCollection(plan);
}

/** A bot-stream result for a tick that sent no author query. Checkpoint untouched. */
export async function botStreamNotRun(): Promise<BotStreamResult> {
  const stored = await readBotCursor();
  const at = stored?.toISOString() ?? null;
  return {
    providerRequests: 0,
    rowsReceived: 0,
    newComments: 0,
    duplicateComments: 0,
    pages: 0,
    oldestFetchedAt: null,
    newestFetchedAt: null,
    checkpointBefore: at,
    checkpointAfter: at,
    reachedEnd: false,
    dryRun: false,
    providerThrottles: 0,
    errors: [],
  };
}

export async function readBotCursor(): Promise<Date | null> {
  const cursor = await prisma.redditIngestionCursor.findFirst({
    where: {
      provider: ARCTIC_SHIFT_PROVIDER,
      subreddit: env.WSB_BANBET_SUBREDDIT,
      contentType: BOT_CURSOR_CONTENT_TYPE,
      threadId: "",
    },
    select: { lastCreatedAt: true },
  });
  return cursor?.lastCreatedAt ?? null;
}

async function writeBotCursor(at: Date, lastExternalId: string | null): Promise<void> {
  await prisma.redditIngestionCursor.upsert({
    where: {
      provider_subreddit_contentType_threadId: {
        provider: ARCTIC_SHIFT_PROVIDER,
        subreddit: env.WSB_BANBET_SUBREDDIT,
        contentType: BOT_CURSOR_CONTENT_TYPE,
        threadId: "",
      },
    },
    create: {
      provider: ARCTIC_SHIFT_PROVIDER,
      subreddit: env.WSB_BANBET_SUBREDDIT,
      contentType: BOT_CURSOR_CONTENT_TYPE,
      threadId: "",
      lastCreatedAt: at,
      lastExternalId,
      lastSuccessfulSyncAt: new Date(),
    },
    update: {
      lastCreatedAt: at,
      lastExternalId,
      lastSuccessfulSyncAt: new Date(),
      consecutiveFailures: 0,
    },
  });
}

/**
 * One page of the bot's comments.
 *
 * THE THROTTLE IS RETRIED, NOT REPORTED. This used to issue the request
 * itself, and a single `422 Timeout. Maybe slow down a bit` ended the whole
 * run — the stream recorded an error, stopped paging, and left the checkpoint
 * where it was. Over a long historical walk that meant a run asking for forty
 * pages routinely delivered four, and one run made ZERO requests and still
 * reported an error, leaving the archive walk parked in September while the bot
 * went on posting through to December.
 *
 * `searchComments` waits the archive out and tries again, so a busy moment
 * costs seconds instead of a run.
 */
async function fetchPage(
  afterEpochSeconds: number,
  pageSize: number,
  stats: ArcticShiftRequestStats,
): Promise<ArcticShiftComment[]> {
  return searchComments(
    {
      author: env.WSB_BANBET_BOT_AUTHOR,
      subreddit: env.WSB_BANBET_SUBREDDIT,
      after: afterEpochSeconds,
      limit: pageSize,
      sort: "asc",
    },
    stats,
  );
}

/**
 * Pull the bot's comments forward from the checkpoint and store them.
 *
 * THE CHECKPOINT ONLY ADVANCES OVER ROWS THAT ARE DURABLY WRITTEN. It is set
 * after each page's writes succeed, never before, so a crash mid-run resumes
 * from the last page that actually landed rather than skipping it.
 */
export async function syncBanbetBotComments(
  options: BotStreamOptions = {},
): Promise<BotStreamResult> {
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, options.pageSize ?? env.WSB_BANBET_FETCH_LIMIT));
  const maxPages = Math.max(1, options.maxPages ?? 20);
  const dryRun = options.dryRun ?? false;
  const delayMs = options.requestDelayMs ?? getRedditDataConfig().arcticShift.requestDelayMs;
  const botHash = hashAuthor(env.WSB_BANBET_BOT_AUTHOR);

  const stats: ArcticShiftRequestStats = newRequestStats();
  const stored = await readBotCursor();
  const start =
    options.since ??
    stored ??
    new Date(Date.now() - env.WSB_BANBET_INITIAL_LOOKBACK_DAYS * 86_400_000);

  const result: BotStreamResult = {
    providerRequests: 0,
    rowsReceived: 0,
    newComments: 0,
    duplicateComments: 0,
    pages: 0,
    oldestFetchedAt: null,
    newestFetchedAt: null,
    checkpointBefore: stored?.toISOString() ?? null,
    checkpointAfter: stored?.toISOString() ?? null,
    reachedEnd: false,
    dryRun,
    providerThrottles: 0,
    errors: [],
  };

  // OVERLAP. The archive's `after` is exclusive and several comments can share
  // one second, so resuming exactly at the checkpoint can step over a sibling
  // of the last row. Rewinding a little costs duplicate rows, which the upsert
  // absorbs, and prevents a silent hole.
  let cursorSeconds = Math.floor(start.getTime() / 1000) - env.WSB_BANBET_OVERLAP_SECONDS;

  for (let page = 0; page < maxPages; page += 1) {
    let rows: ArcticShiftComment[];
    try {
      rows = await fetchPage(cursorSeconds, pageSize, stats);
      result.providerRequests = stats.requests;
      result.providerThrottles = stats.throttles;
    } catch (err) {
      // The checkpoint is NOT advanced: whatever was not fetched is still owed.
      result.errors.push(err instanceof Error ? err.message : String(err));
      break;
    }

    result.pages += 1;
    result.rowsReceived += rows.length;
    if (rows.length === 0) {
      result.reachedEnd = true;
      break;
    }

    let newestInPage: Date | null = null;
    let newestId: string | null = null;
    let stop = false;

    for (const row of rows) {
      const externalId = str(row.id);
      const epoch = Number(row.created_utc);
      if (!externalId || !Number.isFinite(epoch)) continue;

      const postedAt = new Date(epoch * 1000);
      if (options.until && postedAt.getTime() > options.until.getTime()) {
        stop = true;
        break;
      }

      // Belt and braces: the query already filters by author, but a record
      // attributed to anyone else must never be stored as the bot's.
      if (str(row.author) !== env.WSB_BANBET_BOT_AUTHOR) continue;

      if (newestInPage === null || postedAt > newestInPage) {
        newestInPage = postedAt;
        newestId = externalId;
      }
      if (result.oldestFetchedAt === null || postedAt.toISOString() < result.oldestFetchedAt) {
        result.oldestFetchedAt = postedAt.toISOString();
      }
      if (result.newestFetchedAt === null || postedAt.toISOString() > result.newestFetchedAt) {
        result.newestFetchedAt = postedAt.toISOString();
      }

      if (dryRun) {
        result.newComments += 1;
        continue;
      }

      const data = {
        provider: ARCTIC_SHIFT_PROVIDER,
        source: ARCTIC_SHIFT_PROVIDER,
        subreddit: str(row.subreddit) ?? env.WSB_BANBET_SUBREDDIT,
        postExternalId: postIdFrom(row.link_id),
        parentCommentId: parentCommentIdFrom(row.parent_id),
        body: str(row.body),
        url: str(row.permalink) ? `https://www.reddit.com${str(row.permalink)}` : null,
        authorHash: botHash,
        score: Number.isFinite(Number(row.score)) ? Number(row.score) : null,
        // DELIBERATELY EMPTY. The bot's tables name tickers, and extracting
        // them here would add five months of "mentions" to the sentiment and
        // trending figures — inflating community activity with the output of a
        // robot. These rows exist to be parsed as banbets, nothing else.
        tickers: [],
        postedAt,
        redditId: externalId,
      };

      try {
        // Dedupe on Reddit's own comment id, so a message the general sync
        // already stored is updated rather than duplicated.
        const existing = await prisma.socialComments.findUnique({
          where: { externalId },
          select: { id: true },
        });
        if (existing) {
          result.duplicateComments += 1;
        } else {
          await prisma.socialComments.create({ data: { externalId, ...data } });
          result.newComments += 1;
        }
      } catch (err) {
        result.errors.push(`${externalId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Advance only now that this page's writes have happened.
    if (newestInPage && !dryRun && result.errors.length === 0) {
      await writeBotCursor(newestInPage, newestId);
      result.checkpointAfter = newestInPage.toISOString();
    }
    if (newestInPage) cursorSeconds = Math.floor(newestInPage.getTime() / 1000);

    if (stop) break;
    if (rows.length < pageSize) {
      result.reachedEnd = true;
      break;
    }
    if (result.errors.length > 0) break;

    // Pacing, because the archive says so when you do not.
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }

  return result;
}
