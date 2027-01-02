import { env } from "../../config/env.js";
import { getRedditDataConfig } from "../../config/redditDataConfig.js";
import { prisma } from "../../lib/prisma.js";
import { hashAuthor } from "../../repositories/redditContent.repository.js";
import {
  fetchCommentsByIds,
  newRequestStats,
  parentCommentIdFrom,
  postIdFrom,
  type ArcticShiftComment,
  type ArcticShiftRequestStats,
} from "./arcticShiftComments.client.js";
import { parseBanbetCommand } from "./banbetBotParser.service.js";

/**
 * WHO PLACED THE BET.
 *
 * THE PROBLEM. A "BanBet Created" message is the bot REPLYING to somebody's
 * `!banbet TSLA +5% 1d`. The bot's own message never names that somebody --
 * only its outcome message does, months later. So an OPEN bet's owner lives
 * entirely in the parent comment, and the dedicated bot stream fetches only the
 * bot, which means it collects the reply and not the thing replied to. Over a
 * thousand confirmations therefore sat with no bettor at all.
 *
 * THE FIX, AND WHY IT IS CHEAP. Arctic Shift exposes /api/comments/ids, which
 * returns up to fifty comments per request. Twelve hundred missing parents is
 * twenty-four paced requests against a free service, not twelve hundred.
 * Verified against the live API: the endpoint answers with the author and the
 * body, which is everything needed.
 *
 * IT CHECKS BEFORE IT TRUSTS. A fetched comment is accepted as the bettor only
 * if it really is the parent this banbet names, it is not the bot talking to
 * itself, it actually contains a `!banbet` command, that command names the same
 * ticker, and it was written before the bot replied to it. Anything else is
 * counted as a rejection with its reason, never written.
 *
 * NO IDENTITY IS EVER INVENTED. A parent the archive does not have, a deleted
 * account, a body with no command -- each leaves the bet unidentified, and
 * unidentified means its OWN key, not a shared bucket. See
 * `unresolvedBettorKey`.
 */

/**
 * The prefix on a bettor key that stands for "not yet known".
 *
 * WHY NOT ONE SHARED PLACEHOLDER. Every unidentified bet used to carry
 * `anon_unknown`, so a GROUP BY username_hash swept hundreds of unrelated
 * people into a single fictional trader with a combined record. Giving each bet
 * its own key keeps them countable and separable, and the prefix is what lets
 * a leaderboard exclude them in one predicate.
 */
export const UNRESOLVED_BETTOR_PREFIX = "unresolved_";

/** The legacy shared placeholder, still on rows written before this existed. */
export const LEGACY_UNKNOWN_BETTOR = hashAuthor(null);

/** A bettor key unique to one banbet, derived from the bot's own comment id. */
export function unresolvedBettorKey(botCommentId: string): string {
  return `${UNRESOLVED_BETTOR_PREFIX}${botCommentId}`;
}

/** True for both the legacy shared placeholder and a per-bet unresolved key. */
export function isUnresolvedBettor(usernameHash: string | null | undefined): boolean {
  if (!usernameHash) return true;
  return (
    usernameHash === LEGACY_UNKNOWN_BETTOR || usernameHash.startsWith(UNRESOLVED_BETTOR_PREFIX)
  );
}

/** Reddit's placeholder authors, which are absences rather than people. */
function isRealAuthor(author: unknown): author is string {
  if (typeof author !== "string") return false;
  const a = author.trim();
  if (a.length === 0) return false;
  return !["[deleted]", "[removed]", "AutoModerator"].includes(a);
}

export interface ParentRecoveryOptions {
  /** Maximum banbets to attempt in one run. Bounds the provider cost. */
  limit?: number;
  /** Ids per archive request. The API's practical ceiling is 50. */
  batchSize?: number;
  /** Resolve from stored comments only; issue no request and write nothing. */
  dryRun?: boolean;
  /**
   * Try OPEN and AWAITING bets before settled ones. On by default: a settled
   * bet already has the handle from the bot's outcome message, so recovering
   * its parent changes nothing a reader can see.
   */
  activeFirst?: boolean;
  delayMs?: number;
  /**
   * Whether the archive may be asked (pass 2). False while Arctic Shift is not
   * serving the comment stream: no live provider fetches a comment by id, so
   * only the free database pass runs, nothing is counted as "not in archive",
   * and the rest waits for the archive's recovery.
   */
  archive?: boolean;
}

export interface ParentRecoveryResult {
  candidates: number;
  resolvedFromDatabase: number;
  resolvedFromArchive: number;
  parentCommentsStored: number;
  /** Parents not held locally, so only the archive can supply them. */
  needArchive: number;
  /** Given their own unresolved key because no evidence could be found. */
  markedUnresolved: number;
  rejectedNotInArchive: number;
  rejectedDeletedAuthor: number;
  rejectedNoCommand: number;
  rejectedTickerMismatch: number;
  rejectedTimestamp: number;
  rejectedIsBot: number;
  providerRequests: number;
  providerThrottles: number;
  databaseErrors: number;
  dryRun: boolean;
  errors: string[];
}

interface Candidate {
  id: string;
  ticker: string;
  status: string;
  usernameHash: string;
  displayUsername: string | null;
  redditCommentId: string | null;
  botReplyCommentId: string | null;
  createdAt: Date;
  subreddit: string | null;
}

/**
 * Give an unidentified banbet its bettor, from stored comments first and the
 * archive second.
 */
export async function recoverBanbetBettors(
  options: ParentRecoveryOptions = {},
): Promise<ParentRecoveryResult> {
  const limit = Math.max(1, options.limit ?? 500);
  const batchSize = Math.max(1, options.batchSize ?? 50);
  const dryRun = options.dryRun ?? false;
  const activeFirst = options.activeFirst ?? true;
  const delayMs = options.delayMs ?? getRedditDataConfig().arcticShift.requestDelayMs;
  const stats: ArcticShiftRequestStats = newRequestStats();

  const r: ParentRecoveryResult = {
    candidates: 0,
    resolvedFromDatabase: 0,
    resolvedFromArchive: 0,
    parentCommentsStored: 0,
    needArchive: 0,
    markedUnresolved: 0,
    rejectedNotInArchive: 0,
    rejectedDeletedAuthor: 0,
    rejectedNoCommand: 0,
    rejectedTickerMismatch: 0,
    rejectedTimestamp: 0,
    rejectedIsBot: 0,
    providerRequests: 0,
    providerThrottles: 0,
    databaseErrors: 0,
    dryRun,
    errors: [],
  };

  // WHICH BETS NEED THIS. Only confirmed, non-mock rows whose bettor is still
  // unresolved and which name a parent comment to go and look for.
  //
  // ACTIVE FIRST, as the brief asks: `open` and `awaiting_outcome` are the rows
  // where the missing handle is the difference between a visible bet and an
  // anonymous one.
  const candidates = await prisma.$queryRawUnsafe<Candidate[]>(
    `SELECT id,
            ticker,
            status,
            username_hash        AS "usernameHash",
            display_username     AS "displayUsername",
            reddit_comment_id    AS "redditCommentId",
            bot_reply_comment_id AS "botReplyCommentId",
            created_at           AS "createdAt",
            subreddit
       FROM wsb_banbets
      WHERE confirmation = 'confirmed'
        AND is_mock = false
        AND reddit_comment_id IS NOT NULL
        AND (username_hash = $1 OR left(username_hash, length($2)) = $2)
      ORDER BY ${activeFirst ? `(status IN ('open','awaiting_outcome')) DESC,` : ""}
               created_at DESC
      LIMIT $3`,
    LEGACY_UNKNOWN_BETTOR,
    UNRESOLVED_BETTOR_PREFIX,
    limit,
  );
  r.candidates = candidates.length;
  if (candidates.length === 0) return r;

  const parentIds = Array.from(
    new Set(candidates.map((c) => c.redditCommentId).filter((v): v is string => v !== null)),
  );

  // ── Pass 1: whatever Postgres already holds, for free ────────────────────
  const storedParents = await prisma.socialComments.findMany({
    where: { externalId: { in: parentIds } },
    select: { externalId: true, authorHash: true, body: true, postedAt: true },
  });
  const stored = new Map(storedParents.map((p) => [p.externalId, p]));

  /** Identity accepted for one banbet, keyed by banbet id. */
  const resolved = new Map<string, { usernameHash: string; displayUsername: string | null }>();

  for (const c of candidates) {
    const parent = c.redditCommentId ? stored.get(c.redditCommentId) : undefined;
    if (!parent?.authorHash) continue;
    // A stored parent has already been anonymised, so the handle is gone and
    // only the hash remains. That is enough to GROUP a user's bets together,
    // which is what a leaderboard needs; the handle arrives with the bot's
    // outcome message.
    if (isUnresolvedBettor(parent.authorHash)) continue;
    resolved.set(c.id, { usernameHash: parent.authorHash, displayUsername: null });
    r.resolvedFromDatabase += 1;
  }

  // ── Pass 2: ask the archive for the rest, in batches ─────────────────────
  const missingIds = parentIds.filter((id) => !stored.has(id));
  const askArchive = options.archive !== false;
  const missingSet = new Set(askArchive ? missingIds : []);
  r.needArchive = missingIds.length;
  let fetched = new Map<string, ArcticShiftComment>();
  if (!dryRun && askArchive && missingIds.length > 0) {
    try {
      fetched = await fetchCommentsByIds(missingIds, stats, { batchSize, delayMs });
    } catch (err) {
      r.errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  r.providerRequests = stats.requests;
  r.providerThrottles = stats.throttles;

  const botAuthor = env.WSB_BANBET_BOT_AUTHOR.toLowerCase();

  for (const c of candidates) {
    if (resolved.has(c.id)) continue;
    const parentId = c.redditCommentId;
    if (!parentId) continue;
    const row = fetched.get(parentId);
    if (!row) {
      if (!dryRun && missingSet.has(parentId)) r.rejectedNotInArchive += 1;
      continue;
    }

    const author = row.author;
    if (typeof author === "string" && author.toLowerCase() === botAuthor) {
      // The bot replying to itself is not a bettor. Guards against a thread
      // shape where the confirmation hangs off another bot message.
      r.rejectedIsBot += 1;
      continue;
    }
    if (!isRealAuthor(author)) {
      r.rejectedDeletedAuthor += 1;
      continue;
    }

    const body = typeof row.body === "string" ? row.body : "";
    const command = parseBanbetCommand(body);
    if (!command) {
      // The parent must be the wager itself. Without a command we have a
      // comment, not evidence that this person placed this bet.
      r.rejectedNoCommand += 1;
      continue;
    }
    if (command.ticker.toUpperCase() !== c.ticker.toUpperCase()) {
      // A reply chain can put an unrelated comment in the parent slot. A
      // different ticker is proof this is not the matching wager.
      r.rejectedTickerMismatch += 1;
      continue;
    }

    const epoch = Number(row.created_utc);
    if (Number.isFinite(epoch)) {
      const postedAt = new Date(epoch * 1000);
      // The command must predate the bot's confirmation of it. A minute of
      // slack absorbs clock skew between the archive and our stored timestamp.
      if (postedAt.getTime() > c.createdAt.getTime() + 60_000) {
        r.rejectedTimestamp += 1;
        continue;
      }
    }

    resolved.set(c.id, {
      usernameHash: hashAuthor(author),
      // The handle the bot itself would publish on resolution, for a wager
      // placed publicly in a public subreddit. Recovered, not fabricated.
      displayUsername: author,
    });
    r.resolvedFromArchive += 1;

    if (dryRun) continue;

    // CACHE THE PARENT so a second run costs nothing, and so the rest of the
    // pipeline can see the command that started the bet.
    try {
      const existing = await prisma.socialComments.findUnique({
        where: { externalId: parentId },
        select: { id: true },
      });
      if (!existing) {
        await prisma.socialComments.create({
          data: {
            externalId: parentId,
            provider: "arctic_shift",
            source: "arctic_shift",
            subreddit:
              (typeof row.subreddit === "string" ? row.subreddit : null) ??
              c.subreddit ??
              env.WSB_BANBET_SUBREDDIT,
            postExternalId: postIdFrom(row.link_id),
            parentCommentId: parentCommentIdFrom(row.parent_id),
            body,
            url:
              typeof row.permalink === "string" ? `https://www.reddit.com${row.permalink}` : null,
            authorHash: hashAuthor(author),
            score: Number.isFinite(Number(row.score)) ? Number(row.score) : null,
            // DELIBERATELY EMPTY, exactly as for the bot's own messages. These
            // are months-old comments arriving today; extracting their tickers
            // would add historical "mentions" to today's sentiment and trending
            // figures and quietly rewrite community activity that already
            // happened.
            tickers: [],
            postedAt: Number.isFinite(epoch) ? new Date(epoch * 1000) : c.createdAt,
            redditId: parentId,
          },
        });
        r.parentCommentsStored += 1;
      }
    } catch (err) {
      r.databaseErrors += 1;
      r.errors.push(`parent ${parentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── Write identities, and give the rest their own unresolved key ─────────
  for (const c of candidates) {
    const hit = resolved.get(c.id);

    if (!hit) {
      // STILL UNKNOWN. It gets a key of its own so it stops being merged with
      // every other unknown bet. Rows already carrying one are left alone.
      if (c.usernameHash.startsWith(UNRESOLVED_BETTOR_PREFIX)) continue;
      const key = unresolvedBettorKey(c.botReplyCommentId ?? c.id);
      if (dryRun) {
        r.markedUnresolved += 1;
        continue;
      }
      try {
        await prisma.wsbBanbets.update({ where: { id: c.id }, data: { usernameHash: key } });
        r.markedUnresolved += 1;
      } catch (err) {
        r.databaseErrors += 1;
        r.errors.push(`${c.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    if (dryRun) continue;
    try {
      await prisma.wsbBanbets.update({
        where: { id: c.id },
        data: {
          usernameHash: hit.usernameHash,
          // A handle is only ever FILLED IN, never overwritten: the bot's own
          // outcome message is the better source and may already have set it.
          ...(hit.displayUsername && !c.displayUsername?.trim()
            ? { displayUsername: hit.displayUsername }
            : {}),
        },
      });
    } catch (err) {
      r.databaseErrors += 1;
      r.errors.push(`${c.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return r;
}
