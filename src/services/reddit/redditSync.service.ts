import { prisma } from "../../lib/prisma.js";
import { env } from "../../config/env.js";
import { redditConfig } from "../../config/reddit.config.js";
import { increment, setArcticShiftLagSeconds } from "../../lib/metrics.js";
import { saveSocialItems } from "../../repositories/socialSnapshots.repository.js";
import type { SocialPostItem } from "../social/socialData.types.js";
import {
  COMMENTS_AGENT,
  POSTS_AGENT,
  formatUsd,
  recordMindcaseUsage,
  type EfficiencyReport,
} from "./mindcaseBudget.service.js";
import {
  isSaturated,
  nextRequestSize,
  nextSyncDelayMs,
  shouldRetire,
  type SyncOutcome,
} from "./redditSyncPlan.js";
import { canonicalRedditId } from "./sources/adapter.js";
import type { RedditSourceId } from "./sources/catalog.js";
import {
  assessRecovery,
  classifyFailure,
  emptyResponseIsStale,
  onFailure,
  onSuccess,
  type CircuitPolicy,
  type FailureKind,
} from "./sources/circuitBreaker.js";
import { recordCoverage, latestCompleteCoverageEnd } from "./sources/coverage.js";

/**
 * INCREMENTAL REDDIT SYNC.
 *
 * THE ORDER OF OPERATIONS IS THE POINT:
 *
 *     fetch → identify what is new → persist → update the checkpoint
 *
 * The checkpoint moves LAST and only after a successful write. Advancing it
 * first — or in parallel — means a failed persist silently skips a window that
 * nothing will ever fetch again, and Mindcase has no time filter to go back
 * with. A crash must cost a duplicate request, never a hole in the data.
 *
 * WHAT "INCREMENTAL" CAN MEAN HERE. The agent accepts `{ urls, maxResults }`
 * and nothing else: no `after`, `since`, `cursor`, `page` or `offset`. So this
 * cannot ask for "what changed" — it asks for the newest N from a `/new/`
 * listing and stops at the first id already stored. The checkpoint is what makes
 * the NEXT request smaller, not what filters this one.
 *
 * THE BOUNDARY CHECK DOES NOT SAVE MONEY BY ITSELF, and it is worth being
 * precise about that, because it is the easiest thing to fool yourself about:
 * the rows were already returned and already billed by the time we recognise
 * them. What it buys is the DECISION — it proves we have caught up, which is
 * what lets the next request shrink. The saving is in `maxResults`.
 */

/**
 * The DEFAULT cursor namespace, kept as a literal so existing rows keep their
 * identity. Each source owns its own checkpoint row: the unique key already
 * scopes by provider, so a second source needs no schema change and cannot
 * disturb the first one's window.
 */
const PROVIDER = "mindcase";

/** Which upstream a sync is talking to. Decides billing, metrics and cursor. */
export type RedditSource = RedditSourceId;

export type StreamKind = "POSTS" | "COMMENTS";

/**
 * What a fetch hands back.
 *
 * Richer than a bare array because an incremental source knows two things a
 * list cannot express: how far behind the archive is, and what the newest row
 * on the page was even when every row was already stored. Both are needed to
 * decide what happens next, so both travel with the items.
 */
export type FetchOutcome = {
  items: SocialPostItem[];
  /** Median archive lag for this page, seconds. Null when unmeasurable. */
  lagSeconds: number | null;
  /** Newest timestamp SEEN, duplicates included. Undefined = not applicable. */
  newestSeenAt?: Date | null;
  newestSeenId?: string | null;
  /** The page came back full; more is waiting just past it. */
  hasMore?: boolean;
  /** Set by the common adapters (services/reddit/sources/adapter.ts). */
  order?: "asc" | "desc";
  /** desc walks: the walk reached the window start (`after`). */
  reachedWindowStart?: boolean;
  oldestSeenAt?: Date | null;
  /** Records the upstream returned before normalization / window filtering. */
  receivedCount?: number;
  pages?: number;
  /** Paid providers: what the ledger settled for this call. */
  chargedUsd?: number;
  removedRedditIds?: string[];
  paginationValid?: boolean;
  stopReason?: string;
};

/**
 * The window a fetch should ask for.
 *
 * The metered provider has no server-side time filter and ignores this; Arctic
 * Shift takes it as `after`/`before` and returns only what is genuinely new.
 * It is computed the same way for both so the two paths cannot drift.
 */
export type SyncWindow = {
  /** Exclusive lower bound, already widened by the overlap. Null = cold start. */
  after: Date | null;
  before: Date;
};

export type SyncCursor = {
  lastCreatedAt: Date | null;
  lastExternalId: string | null;
  consecutiveEmptyRuns: number;
  lastRowsReceived: number;
  lastNewItems: number;
  priority: number;
  isActive: boolean;
  /** Consecutive failed attempts against THIS source. Reset to 0 on success. */
  consecutiveFailures: number;
  /** While in the future, this source is benched and the fallback owns the stream. */
  cooldownUntil: Date | null;
  /** Circuit breaker state (services/reddit/sources/circuitBreaker.ts). */
  circuitState: string;
  consecutiveSuccesses: number;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastSuccessfulSyncAt: Date | null;
  lastAttemptAt: Date | null;
};

/**
 * The usage report for a FREE source.
 *
 * A literal zero rather than a call into the metered ledger. Recording a free
 * fetch there would both distort the cost estimate and count toward the budget
 * guard, so the free path never touches it at all.
 */
const FREE_REPORT: EfficiencyReport = {
  rowsReceived: 0,
  newItems: 0,
  duplicateItems: 0,
  estimatedCostUsd: 0,
  newItemRate: 0,
  duplicateRate: 0,
  costPerNewItem: null,
};

/**
 * WHERE A COLD START BEGINS.
 *
 * Never "the beginning". An ascending query with no lower bound asks the
 * archive for the oldest content it holds, so a missing checkpoint must resolve
 * to a recent instant or the first tick starts ingesting the community from its
 * founding year.
 *
 * The preferred answer is the newest row already stored for this stream: it
 * makes a restart gap-free without needing the checkpoint to have survived, and
 * it is the same value regardless of which source wrote that row — which is
 * what lets the two sources hand off to each other.
 *
 * That is only trusted while it is RECENT, though. A high-water mark from weeks
 * ago is not a resume point, it is a backfill request, and a routine tick must
 * not start one on its own. Beyond the floor the window falls back to the
 * configured look-back, which is a small, bounded amount of recent history.
 */
export async function coldStartWindow(
  community: string,
  contentType: StreamKind,
  now: Date,
  provider: string = PROVIDER,
): Promise<Date> {
  const lookback = new Date(
    now.getTime() - redditConfig.initialLookbackMinutes * 60_000,
  );
  const floor = new Date(now.getTime() - env.ARCTIC_SHIFT_MAX_CATCHUP_HOURS * 3_600_000);

  // B1 (diagnostic 2026-12-29). The anchor used to be the newest stored row of
  // ANY provider. After the 12-17 archive outage the metered fallback stored a
  // handful of 12-23 posts, so the archive's cold start resumed from 12-23 and
  // silently skipped 12-17..12-23 — the very range it had failed to deliver.
  // The anchor is now, in order: the end of VERIFIED coverage for this stream
  // (written by whichever provider actually covered it), then THIS provider's
  // own newest row. A row another provider happened to store proves nothing
  // about the range before it.
  let known: Date | null = null;
  try {
    known = await latestCompleteCoverageEnd(community, contentType);
    if (!known) {
      const where = { subreddit: community, provider };
      const newest =
        contentType === "POSTS"
          ? await prisma.socialPosts.findFirst({ where, orderBy: { postedAt: "desc" }, select: { postedAt: true } })
          : await prisma.socialComments.findFirst({ where, orderBy: { postedAt: "desc" }, select: { postedAt: true } });
      known = newest?.postedAt ?? null;
    }
    if (known && known.getTime() > floor.getTime()) return known;
  } catch (err) {
    // A database that cannot answer must not widen the window. The look-back is
    // the safe reading of "we do not know where we were".
    console.warn(
      "[reddit-sync] could not read the stored high-water mark; using the look-back:",
      err instanceof Error ? err.message : err,
    );
    return lookback;
  }

  // Beyond the floor: a routine tick does not backfill. The skipped range is
  // RECORDED as a gap so historical recovery (scripts/recoverRedditHistory.ts)
  // can fill it deliberately, instead of it vanishing.
  if (known && known.getTime() < lookback.getTime()) {
    await recordCoverage({
      subreddit: community,
      contentType,
      provider,
      startAt: known,
      endAt: lookback,
      status: "missing",
      origin: "cold_start",
      reason: `cold start beyond the ${env.ARCTIC_SHIFT_MAX_CATCHUP_HOURS}h catch-up floor; resumed at the look-back`,
    });
  }
  return lookback;
}

/** Read a stream's checkpoint, or the cold-start defaults. */
export async function readCursor(
  community: string,
  contentType: StreamKind,
  threadId = "",
  provider: string = PROVIDER,
): Promise<SyncCursor> {
  const row = await prisma.redditIngestionCursor.findUnique({
    where: {
      provider_subreddit_contentType_threadId: {
        provider,
        subreddit: community,
        contentType,
        threadId,
      },
    },
  });

  return {
    lastCreatedAt: row?.lastCreatedAt ?? null,
    lastExternalId: row?.lastExternalId ?? null,
    consecutiveEmptyRuns: row?.consecutiveEmptyRuns ?? 0,
    lastRowsReceived: row?.lastRowsReceived ?? 0,
    lastNewItems: row?.lastNewItems ?? 0,
    priority: row?.priority ?? 2,
    isActive: row?.isActive ?? true,
    // The fallback state machine's durable memory. On the cursor row rather
    // than in a module-level Map so a crash-looping worker cannot forget that
    // the primary is unhealthy and re-authorize metered spend on every boot.
    consecutiveFailures: row?.consecutiveFailures ?? 0,
    cooldownUntil: row?.cooldownUntil ?? null,
    circuitState: row?.circuitState ?? "CLOSED",
    consecutiveSuccesses: row?.consecutiveSuccesses ?? 0,
    lastErrorCode: row?.lastErrorCode ?? null,
    lastErrorMessage: row?.lastErrorMessage ?? null,
    lastSuccessfulSyncAt: row?.lastSuccessfulSyncAt ?? null,
    lastAttemptAt: row?.lastAttemptAt ?? null,
  };
}

/**
 * Advance a checkpoint. CALLED ONLY AFTER A SUCCESSFUL PERSIST.
 *
 * `lastCreatedAt` is the newest timestamp among items we actually STORED, never
 * the newest we saw. If ten items came back and eight were written, the
 * checkpoint belongs at the eighth — claiming the tenth would abandon two items
 * this provider cannot be asked for again.
 */
async function commitCursor(params: {
  community: string;
  contentType: StreamKind;
  threadId?: string;
  newestStoredAt: Date | null;
  newestStoredId: string | null;
  /**
   * Newest item SEEN on this page, stored or already-known.
   *
   * THE ANTI-PIN. With a server-side `after` filter, advancing only to the
   * newest item actually STORED deadlocks a stream the moment a full page comes
   * back entirely duplicate: nothing was stored, the checkpoint does not move,
   * and the identical page is requested forever while genuinely new content
   * sits just past its edge. Advancing to the newest SEEN row cannot skip
   * anything - a seen row is by definition one we already hold - and it is what
   * lets the window walk forward through a wall of duplicates.
   *
   * The metered provider leaves this undefined: with no `after` to send, its
   * pages are not a walk and the stored-only rule remains the safe one there.
   */
  newestSeenAt?: Date | null;
  newestSeenId?: string | null;
  outcome: SyncOutcome;
  baseIntervalMs: number;
  isProtected: boolean;
  priority: number;
  provider?: string;
  /**
   * Apply circuit-breaker transitions (CLOSED / HALF_OPEN → CLOSED). Without
   * it a success simply clears any bench, the pre-circuit behaviour.
   */
  circuit?: { policy: CircuitPolicy; validForRecovery: boolean };
}): Promise<void> {
  const provider = params.provider ?? PROVIDER;
  const empty = params.outcome.newItems === 0;
  const previous = await readCursor(
    params.community,
    params.contentType,
    params.threadId ?? "",
    provider,
  );
  const consecutiveEmptyRuns = empty ? previous.consecutiveEmptyRuns + 1 : 0;
  const now = new Date();

  const identity = {
    provider,
    subreddit: params.community,
    contentType: params.contentType,
    threadId: params.threadId ?? "",
  };

  // Prefer the newest SEEN row when the caller supplied one (see the field docs
  // above); fall back to the newest STORED row otherwise.
  const advanceTo = params.newestSeenAt ?? params.newestStoredAt;
  const advanceId = params.newestSeenAt ? (params.newestSeenId ?? null) : params.newestStoredId;

  const state = {
    // Never move the checkpoint BACKWARDS. A provider that returns an older
    // batch than last time — reordering, a partial crawl — must not rewind a
    // window that has already been processed.
    ...(advanceTo && (!previous.lastCreatedAt || advanceTo > previous.lastCreatedAt)
      ? { lastCreatedAt: advanceTo, lastExternalId: advanceId }
      : {}),
    lastAttemptAt: now,
    lastSuccessfulSyncAt: now,
    consecutiveEmptyRuns,
    lastRowsReceived: params.outcome.rowsReceived,
    lastNewItems: params.outcome.newItems,
    // A saturated response means there is probably more just past the edge.
    // Recorded so the next size decision can see it without re-deriving it.
    hasMore: isSaturated(params.outcome),
    nextSyncAt: new Date(
      now.getTime() + nextSyncDelayMs(params.baseIntervalMs, consecutiveEmptyRuns),
    ),
    priority: params.priority,
    isActive: !shouldRetire(consecutiveEmptyRuns, params.isProtected),
    // A successful cycle ends any bench sentence for this source. Clearing it
    // HERE - after a durable write - is what makes recovery automatic: the next
    // `resolveSourceFor` reads a healthy row and stops using the fallback.
    // With a circuit policy, a HALF_OPEN provider instead needs consecutive
    // VALID probes before it closes (failback only after a stable recovery).
    ...(params.circuit
      ? onSuccess(
          previous,
          { validForRecovery: params.circuit.validForRecovery },
          params.circuit.policy,
          now,
        )
      : { consecutiveFailures: 0, cooldownUntil: null, circuitState: "CLOSED", consecutiveSuccesses: 0 }),
    lastErrorCode: null,
  };

  await prisma.redditIngestionCursor.upsert({
    where: { provider_subreddit_contentType_threadId: identity },
    create: { ...identity, ...state },
    update: state,
  });
}

/**
 * Record a failed attempt WITHOUT moving the checkpoint.
 *
 * The whole contract: a provider outage or a database error leaves the window
 * exactly where it was, so the next run re-requests it. Nothing is skipped.
 */
async function recordFailure(
  community: string,
  contentType: StreamKind,
  threadId: string,
  message: string,
  baseIntervalMs: number,
  options: {
    provider?: string;
    /** Consecutive failures that bench this source. 0 disables benching. */
    failureThreshold?: number;
    /** How long a benched source stays benched before it is probed again. */
    cooldownMs?: number;
    /** Circuit policy: exponential cooldown, Retry-After, long-cooldown kinds. */
    circuit?: CircuitPolicy;
    /** The classified cause (stored in last_error_code). */
    failure?: { kind: FailureKind; retryAfterSeconds?: number };
  } = {},
): Promise<void> {
  const provider = options.provider ?? PROVIDER;
  const identity = {
    provider,
    subreddit: community,
    contentType,
    threadId,
  };

  // Read-then-write rather than a bare increment, because the DECISION to bench
  // depends on the resulting count. A blind `{ increment: 1 }` cannot tell
  // whether it has just crossed the threshold.
  const previous = await readCursor(community, contentType, threadId, provider).catch(
    () => null,
  );
  const failures = (previous?.consecutiveFailures ?? 0) + 1;
  const threshold = options.failureThreshold ?? 0;
  const benched =
    threshold > 0 && failures >= threshold && options.cooldownMs !== undefined;
  const now = new Date();

  const circuit = options.circuit
    ? onFailure(
        {
          circuitState: previous?.circuitState ?? "CLOSED",
          consecutiveFailures: previous?.consecutiveFailures ?? 0,
          consecutiveSuccesses: previous?.consecutiveSuccesses ?? 0,
          cooldownUntil: previous?.cooldownUntil ?? null,
        },
        options.failure ?? { kind: "unknown" },
        options.circuit,
        now,
      )
    : null;
  if (circuit && circuit.circuitState === "OPEN" && previous?.circuitState !== "OPEN") {
    increment("reddit_circuit_opened_total");
  }

  const state = {
    lastAttemptAt: now,
    lastErrorMessage: message.slice(0, 500),
    ...(options.failure ? { lastErrorCode: options.failure.kind } : {}),
    consecutiveFailures: circuit ? circuit.consecutiveFailures : failures,
    // Backed off, but not retired: a failing stream is not a quiet one.
    nextSyncAt: new Date(now.getTime() + baseIntervalMs),
    // ONE isolated failure must not move spend to a metered provider. The bench
    // is applied only once the count reaches the configured threshold, and it
    // expires on its own so recovery needs no operator action.
    ...(circuit
      ? {
          circuitState: circuit.circuitState,
          consecutiveSuccesses: circuit.consecutiveSuccesses,
          ...(circuit.cooldownUntil ? { cooldownUntil: circuit.cooldownUntil } : {}),
        }
      : benched
        ? { cooldownUntil: new Date(now.getTime() + (options.cooldownMs ?? 0)) }
        : {}),
  };

  try {
    await prisma.redditIngestionCursor.upsert({
      where: { provider_subreddit_contentType_threadId: identity },
      create: { ...identity, ...state },
      update: state,
    });
  } catch (err) {
    console.error("[reddit-sync] could not record failure:", err);
  }
}

/**
 * Bench a source that is WORKING but too far behind to be useful.
 *
 * Separate from `recordFailure` on purpose: excessive archive lag is not an
 * error, and counting it as one would conflate "the upstream is broken" with
 * "the upstream is healthy and merely slow". They need different logs, and the
 * failure counter must stay a count of actual failures.
 */
export async function benchSource(params: {
  community: string;
  contentType: StreamKind;
  threadId?: string;
  provider: string;
  cooldownMs: number;
  reason: string;
}): Promise<void> {
  const identity = {
    provider: params.provider,
    subreddit: params.community,
    contentType: params.contentType,
    threadId: params.threadId ?? "",
  };
  const state = {
    lastAttemptAt: new Date(),
    lastErrorMessage: params.reason.slice(0, 500),
    lastErrorCode: "stale_data",
    cooldownUntil: new Date(Date.now() + params.cooldownMs),
    circuitState: "OPEN",
    consecutiveSuccesses: 0,
  };
  try {
    await prisma.redditIngestionCursor.upsert({
      where: { provider_subreddit_contentType_threadId: identity },
      create: { ...identity, ...state },
      update: state,
    });
  } catch (err) {
    console.error("[reddit-sync] could not bench source:", err);
  }
}

/**
 * Circuit transition ONLY, on a provider's community-level row — for the
 * per-thread mode, whose checkpoints live on per-thread rows but whose health
 * is a fact about the provider. Never touches checkpoint fields.
 */
export async function recordProviderHealth(params: {
  community: string;
  contentType: StreamKind;
  provider: string;
  ok: boolean;
  failure?: { kind: FailureKind; retryAfterSeconds?: number };
  policy: CircuitPolicy;
  validForRecovery?: boolean;
}): Promise<void> {
  const identity = { provider: params.provider, subreddit: params.community, contentType: params.contentType, threadId: "" };
  try {
    const row = await readCursor(params.community, params.contentType, "", params.provider);
    const now = new Date();
    const update = params.ok
      ? onSuccess(row, { validForRecovery: params.validForRecovery ?? true }, params.policy, now)
      : onFailure(row, params.failure ?? { kind: "unknown" }, params.policy, now);
    const state = {
      circuitState: update.circuitState,
      consecutiveFailures: update.consecutiveFailures,
      consecutiveSuccesses: update.consecutiveSuccesses,
      cooldownUntil: update.cooldownUntil,
      lastAttemptAt: now,
      ...(params.ok ? { lastSuccessfulSyncAt: now, lastErrorCode: null } : { lastErrorCode: params.failure?.kind ?? "unknown" }),
    };
    await prisma.redditIngestionCursor.upsert({
      where: { provider_subreddit_contentType_threadId: identity },
      create: { ...identity, ...state },
      update: state,
    });
  } catch (err) {
    console.error("[reddit-sync] could not record provider health:", err instanceof Error ? err.message : err);
  }
}

/**
 * Which of these items are NOT already stored.
 *
 * One query against the unique external ids rather than one per item. This is
 * also the boundary check: an id we recognise is the edge of what we have.
 */
async function partitionNew(
  items: SocialPostItem[],
  kind: StreamKind,
): Promise<{ fresh: SocialPostItem[]; knownCount: number }> {
  if (items.length === 0) return { fresh: [], knownCount: 0 };

  const ids = items.map((i) => i.id);
  // THE CROSS-SOURCE IDENTITY. `external_id` is not comparable between sources:
  // the metered provider rarely returns a usable Reddit id and falls back to a
  // content hash, so the stored corpus is keyed on values the archive will never
  // produce. Matching on `external_id` alone would therefore classify every
  // historical row as unseen and re-ingest the entire corpus under new ids.
  //
  // That is not a self-correcting mistake. Ticker activity counts only
  // first-time associations and only ever increments, so a duplicated corpus
  // permanently inflates every ranking derived from it.
  //
  // `reddit_id` — the `t3_`/`t1_` fullname — IS common to both: the metered rows
  // carry it correctly even when their `external_id` is a hash. So identity is
  // "either key matches", which makes the two sources interchangeable without
  // migrating a single row.
  //
  // CANONICAL, across every provider. Stored `reddit_id` values come in both
  // forms (2,542 archive comments hold the bare id, the rest `t1_…`), and each
  // new provider reports its own form, so the lookup asks for every spelling
  // of each canonical id and compares canonically. The unique expression
  // indexes on regexp_replace(reddit_id,'^t[0-9]_','') back this up in the DB.
  const prefix = kind === "POSTS" ? "t3_" : "t1_";
  const canonical = new Set<string>();
  for (const item of items) {
    for (const value of [item.redditId, item.id]) {
      const bare = canonicalRedditId(value ?? null);
      if (bare) canonical.add(bare);
    }
  }
  const spellings = [...canonical].flatMap((bare) => [bare, `${prefix}${bare}`]);

  const where = {
    OR: [
      { externalId: { in: ids } },
      ...(spellings.length > 0 ? [{ redditId: { in: spellings } }, { externalId: { in: [...canonical] } }] : []),
    ],
  };
  const existing =
    kind === "POSTS"
      ? await prisma.socialPosts.findMany({ where, select: { externalId: true, redditId: true } })
      : await prisma.socialComments.findMany({ where, select: { externalId: true, redditId: true } });

  const knownExternalIds = new Set(existing.map((r) => r.externalId));
  const knownCanonical = new Set<string>();
  for (const row of existing) {
    for (const value of [row.redditId, row.externalId]) {
      const bare = canonicalRedditId(value ?? null);
      if (bare) knownCanonical.add(bare);
    }
  }

  const fresh: SocialPostItem[] = [];
  const batch = new Set<string>();
  for (const item of items) {
    const bare = canonicalRedditId(item.redditId ?? null) ?? canonicalRedditId(item.id);
    if (knownExternalIds.has(item.id)) continue;
    if (bare && knownCanonical.has(bare)) continue;
    // The same Reddit item twice in one response (overlapping pages) is stored once.
    if (bare && batch.has(bare)) continue;
    if (bare) batch.add(bare);
    fresh.push(item);
  }

  return { fresh, knownCount: items.length - fresh.length };
}

function newestOf(items: SocialPostItem[]): { at: Date | null; id: string | null } {
  let at: Date | null = null;
  let id: string | null = null;
  for (const item of items) {
    const t = new Date(item.createdAt);
    if (Number.isNaN(t.getTime())) continue;
    if (!at || t > at) {
      at = t;
      id = item.id;
    }
  }
  return { at, id };
}

// A quiet page is a successful observation. A failed request says nothing
// about activity. Throw only after all scheduled requests have been attempted
// so one provider failure cannot prevent the rest of the cycle from running.
export function checkSyncAttempts(stream: StreamKind, attempts: number, failures: number, pauses: string[] = []) {
  if (attempts === 0 && pauses.length) {
    throw new Error(`Reddit ${stream}: every provider in cooldown (circuit open) or ineligible, no requests. ${pauses.join("; ")}`);
  }
  if (attempts > 0 && attempts === failures) {
    throw new Error(`Reddit ${stream}: all ${attempts} sync attempts failed. Check ingestion cursor errors.`);
  }
  return { attempts, failures };
}

export type SyncResult = {
  /** Persisted community-wide page, bounded by its actual pagination frontier. */
  coverage?: { start: number; end: number; complete: boolean };
  community: string;
  threadId: string;
  /** Which upstream actually answered. Exactly one per cycle, always. */
  source: RedditSource;
  /** Archive lag observed this cycle. Null when the source cannot report it. */
  lagSeconds: number | null;
  /** The page came back full; a catch-up pass may be warranted. */
  hasMore: boolean;
  /**
   * Newest timestamp this page SAW, duplicates included.
   *
   * The catch-up loop pages from this rather than from the checkpoint — see
   * `afterOverride`. Null when the source reports no position.
   */
  newestSeenAt: Date | null;
  requested: number;
  rowsReceived: number;
  newItems: number;
  duplicates: number;
  storedPosts: number;
  storedComments: number;
  estimatedCostUsd: number;
  boundaryFound: boolean;
  durationMs: number;
  error?: string;
  /** Classified cause of `error` (circuitBreaker FailureKind). */
  failureKind?: FailureKind;
  /** The response proved current data (HALF_OPEN → CLOSED progress). */
  validForRecovery?: boolean;
  recoveryReason?: string;
  /** Deleted/removed items reported by the provider and recorded. */
  removals?: number;
  pages?: number;
  role?: "serve" | "probe";
};

/**
 * What one persisted page PROVES about the community's timeline — the coverage
 * record the dashboard tape reads back from worker_runs (tapeMomentum.coverage)
 * to decide whether a "previous 24h" count is a confirmed number or a gap.
 *
 *   page came back full   covered up to the newest row seen; more may follow
 *   short page with rows  covered up to `before` minus the measured archive lag
 *   EMPTY page, lag unknown   proves NOTHING
 *
 * The last case is the one that matters. Archive lag is measured from the rows
 * themselves (retrieved_on − created_utc), so an empty response carries no lag
 * at all, and "no rows" from an archive that has stopped indexing looks exactly
 * like "no rows" from a quiet hour. Recording it as complete coverage up to
 * `before` let a run of empty 30-minute look-back windows (2026-12-18..20, the
 * archive returning nothing for r/wallstreetbets) chain into "48 h fully
 * covered, zero mentions" — a confirmed zero that would have marked every
 * ticker NEW the moment content arrived again. An empty page with unknown lag
 * is therefore recorded as zero-length and incomplete: the window was ASKED,
 * not covered. Pure — exported for tests.
 */
export function pageCoverage(
  window: SyncWindow,
  fetched: Pick<FetchOutcome, "items" | "lagSeconds" | "hasMore" | "newestSeenAt">,
): { start: number; end: number; complete: boolean } {
  const start = window.after?.getTime() ?? window.before.getTime();
  if (fetched.items.length === 0 && fetched.lagSeconds === null) {
    return { start, end: start, complete: false };
  }
  return {
    start,
    end: fetched.hasMore
      ? fetched.newestSeenAt?.getTime() ?? 0
      : window.before.getTime() - Math.max(0, fetched.lagSeconds ?? 0) * 1000,
    complete: fetched.hasMore === false,
  };
}

/**
 * Coverage for ANY provider. Ascending archives keep `pageCoverage` exactly;
 * a newest-first walk covers [oldest row seen, before] — or the whole window
 * when it reached `after` — and reports the unreached remainder as a gap.
 * Zero rows without a server-side bound prove nothing. Pure — exported.
 */
export function resultCoverage(
  window: SyncWindow,
  fetched: Pick<
    FetchOutcome,
    "items" | "lagSeconds" | "hasMore" | "newestSeenAt" | "order" | "reachedWindowStart" | "oldestSeenAt" | "receivedCount" | "stopReason"
  >,
): { start: number; end: number; complete: boolean; gap?: { start: number; end: number; reason: string } } {
  if (fetched.order !== "desc") return pageCoverage(window, fetched);
  const before = window.before.getTime();
  const after = window.after?.getTime() ?? null;
  const received = fetched.receivedCount ?? fetched.items.length;
  if (fetched.reachedWindowStart && after !== null) return { start: after, end: before, complete: true };
  if (received === 0) return { start: before, end: before, complete: false };
  const oldest = fetched.oldestSeenAt?.getTime() ?? before;
  const start = after !== null ? Math.max(after, oldest) : oldest;
  return {
    start,
    end: before,
    complete: true,
    ...(after !== null && oldest > after
      ? { gap: { start: after, end: oldest, reason: fetched.stopReason ?? "walk stopped before the window start" } }
      : {}),
  };
}

/** Record deletions a provider reported, for rows we hold. Best-effort. */
async function recordRemovals(kind: StreamKind, ids: string[] | undefined, provider: string): Promise<number> {
  if (!ids || ids.length === 0) return 0;
  try {
    const prefix = kind === "POSTS" ? "t3_" : "t1_";
    const spellings = ids.flatMap((id) => [id, `${prefix}${id}`]);
    const where = { OR: [{ externalId: { in: ids } }, { redditId: { in: spellings } }] };
    const rows =
      kind === "POSTS"
        ? await prisma.socialPosts.findMany({ where, select: { externalId: true } })
        : await prisma.socialComments.findMany({ where, select: { externalId: true } });
    if (rows.length === 0) return 0;
    const column = kind === "POSTS" ? "redditPostId" : "redditCommentId";
    const already = await prisma.deletedOrChangedContentEvents.findMany({
      where: { [column]: { in: rows.map((r) => r.externalId) }, eventType: "removed" },
      select: { redditPostId: true, redditCommentId: true },
    });
    const seen = new Set(already.map((a) => a.redditPostId ?? a.redditCommentId));
    const fresh = rows.filter((r) => !seen.has(r.externalId));
    if (fresh.length === 0) return 0;
    await prisma.deletedOrChangedContentEvents.createMany({
      data: fresh.map((r) => ({
        contentType: kind === "POSTS" ? "post" : "comment",
        [column]: r.externalId,
        eventType: "removed",
        detail: { provider },
      })),
    });
    return fresh.length;
  } catch (err) {
    console.warn("[reddit-sync] could not record removals:", err instanceof Error ? err.message.split("\n")[0] : err);
    return 0;
  }
}

/**
 * The shared body of a sync: buy rows, work out what is new, store it, then —
 * and only then — move the checkpoint.
 *
 * Both streams run through here so the checkpoint contract cannot drift between
 * posts and comments. The caller supplies only how to fetch.
 */
async function runSync(params: {
  community: string;
  contentType: StreamKind;
  threadId: string;
  priority: number;
  isProtected: boolean;
  baseIntervalMs: number;
  bounds: { min: number; max: number };
  /**
   * Buy/collect rows. Receives the window as well as the size, because a source
   * with a server-side time filter can use it and one without it can ignore it.
   */
  fetch: (maxResults: number, window: SyncWindow) => Promise<FetchOutcome>;
  /** Which upstream is being used this cycle. Decides billing and the cursor. */
  source?: RedditSource;
  /** Overlap, in seconds, subtracted from the checkpoint to build `after`. */
  overlapSeconds?: number;
  /**
   * Start this pass HERE instead of at the stored checkpoint, with no overlap.
   *
   * Used only by the catch-up loop, to page forward WITHIN one tick. The
   * checkpoint cannot serve that purpose: it is durable state that must never
   * rewind, so it deliberately refuses to move for a page that lies entirely
   * behind it — which is exactly what a page consumed by the overlap looks
   * like. Deriving every page's window from the checkpoint therefore makes the
   * second page identical to the first. Pagination position and durable
   * position are different things and this is the former.
   */
  afterOverride?: Date;
  /** Consecutive failures that bench this source. Omit to never bench. */
  failureThreshold?: number;
  cooldownMs?: number;
  /**
   * The circuit policy for THIS provider on this stream. When given, failures
   * are classified and transition the circuit (exponential cooldown,
   * Retry-After, HALF_OPEN probes); successes must be VALID to close it.
   */
  circuit?: CircuitPolicy;
  /** A successful empty response is a failure once the position is this old. */
  staleAfterMs?: number;
  /** "probe" = a bounded recovery request against a HALF_OPEN provider. */
  role?: "serve" | "probe";
}): Promise<SyncResult> {
  const started = Date.now();
  const source: RedditSource = params.source ?? "mindcase";
  // Each source keeps its own checkpoint row, so switching between them cannot
  // corrupt the other's window.
  const cursorProvider = source;
  const metered = source === "mindcase";
  const isArchive = source === "arctic_shift";
  const cursor = await readCursor(
    params.community,
    params.contentType,
    params.threadId,
    cursorProvider,
  );

  // THE WINDOW. `after` is EXCLUSIVE upstream, and archives hand out several
  // items sharing one second, so asking for `> checkpoint` silently drops every
  // sibling of the checkpoint item. Widening by the overlap and de-duplicating
  // by id afterwards is what makes the boundary lossless.
  const overlapMs = (params.overlapSeconds ?? 0) * 1_000;
  const now = new Date();
  const floor = new Date(now.getTime() - env.ARCTIC_SHIFT_MAX_CATCHUP_HOURS * 3_600_000);

  // A checkpoint is usable only while it is recent. One from far enough back is
  // indistinguishable from none at all for scheduling purposes, and following it
  // would turn a routine tick into an unbounded historical backfill.
  const usableCheckpoint =
    cursor.lastCreatedAt && cursor.lastCreatedAt.getTime() > floor.getTime()
      ? cursor.lastCreatedAt
      : null;

  // An explicit pagination position wins, and takes NO overlap: the overlap
  // exists to re-examine the boundary around a durable checkpoint, and
  // re-applying it to each page of a walk would drag every page back over
  // ground the previous one just covered.
  let window: SyncWindow;
  if (params.afterOverride) {
    window = { after: params.afterOverride, before: now };
  } else {
    const anchor =
      usableCheckpoint ?? (await coldStartWindow(params.community, params.contentType, now, cursorProvider));
    window = { after: new Date(anchor.getTime() - overlapMs), before: now };
  }

  const requested = nextRequestSize(
    cursor.lastRowsReceived > 0
      ? {
          rowsReceived: cursor.lastRowsReceived,
          newItems: cursor.lastNewItems,
          requested: cursor.lastRowsReceived,
        }
      : null,
    params.bounds,
  );

  const base: SyncResult = {
    community: params.community,
    threadId: params.threadId,
    source,
    lagSeconds: null,
    hasMore: false,
    newestSeenAt: null,
    requested,
    rowsReceived: 0,
    newItems: 0,
    duplicates: 0,
    storedPosts: 0,
    storedComments: 0,
    estimatedCostUsd: 0,
    boundaryFound: false,
    durationMs: 0,
    role: params.role ?? "serve",
  };

  let fetched: FetchOutcome;
  try {
    fetched = await params.fetch(requested, window);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (metered) {
      // A failed metered request may still have billed for rows; we cannot know
      // how many, so it is recorded as an error with zero rather than omitted.
      await recordMindcaseUsage({
        agent: params.contentType === "POSTS" ? POSTS_AGENT : COMMENTS_AGENT,
        community: params.community,
        threadId: params.threadId,
        rowsReceived: 0,
        newItems: 0,
        outcome: "error",
        error: message,
        durationMs: Date.now() - started,
      });
    } else if (isArchive) {
      increment("arctic_shift_errors_total");
    }
    const failure = classifyFailure(err);
    await recordFailure(
      params.community,
      params.contentType,
      params.threadId,
      message,
      params.baseIntervalMs,
      {
        provider: cursorProvider,
        ...(params.failureThreshold !== undefined
          ? { failureThreshold: params.failureThreshold }
          : {}),
        ...(params.cooldownMs !== undefined ? { cooldownMs: params.cooldownMs } : {}),
        ...(params.circuit ? { circuit: params.circuit } : {}),
        failure,
      },
    );
    return { ...base, source, durationMs: Date.now() - started, error: message, failureKind: failure.kind };
  }

  const items = fetched.items;
  const received = fetched.receivedCount ?? items.length;

  // A 200 WITH NOTHING IN IT is not automatically health. The 2026-12-18..21
  // archive answered every request with zero rows while it held nothing after
  // 12-17. Once this provider's own position is older than the staleness limit,
  // an empty answer counts as a failure (stale_data) so the circuit can move
  // the stream to the next provider instead of reporting quiet success.
  if (
    params.circuit &&
    received === 0 &&
    !fetched.reachedWindowStart &&
    emptyResponseIsStale({
      itemCount: received,
      lastPositionAt: cursor.lastCreatedAt,
      staleAfterMs: params.staleAfterMs ?? Number.POSITIVE_INFINITY,
      now,
    })
  ) {
    const message = `stale: ${source} returned no rows; its newest position is ${cursor.lastCreatedAt?.toISOString()}`;
    await recordFailure(params.community, params.contentType, params.threadId, message, params.baseIntervalMs, {
      provider: cursorProvider,
      circuit: params.circuit,
      failure: { kind: "stale_data" },
    });
    return { ...base, source, durationMs: Date.now() - started, error: message, failureKind: "stale_data" };
  }

  const { fresh, knownCount } = await partitionNew(items, params.contentType);
  const outcome: SyncOutcome = {
    rowsReceived: items.length,
    newItems: fresh.length,
    requested,
  };
  if (knownCount > 0) {
    increment(
      metered ? "mindcase_sync_skipped_boundary_total" : "arctic_shift_duplicate_items_total",
      metered ? 1 : knownCount,
    );
  }
  if (isArchive) {
    increment("arctic_shift_requests_total");
    increment(
      params.contentType === "POSTS"
        ? "arctic_shift_posts_received_total"
        : "arctic_shift_comments_received_total",
      outcome.rowsReceived,
    );
    increment("arctic_shift_new_items_total", outcome.newItems);
    if (fetched.lagSeconds !== null) setArcticShiftLagSeconds(fetched.lagSeconds);
  }

  let report: EfficiencyReport;
  let stored = { posts: 0, comments: 0 };

  try {
    // PERSIST BEFORE THE CHECKPOINT MOVES. Only the fresh items are written:
    // re-upserting a row we already have would refresh `fetched_at` for no
    // reason and make "new" unmeasurable on the next pass.
    if (fresh.length > 0) stored = await saveSocialItems(fresh);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    report = metered
      ? await recordMindcaseUsage({
          agent: params.contentType === "POSTS" ? POSTS_AGENT : COMMENTS_AGENT,
          community: params.community,
          threadId: params.threadId,
          rowsReceived: outcome.rowsReceived,
          newItems: 0,
          outcome: "error",
          error: message,
          durationMs: Date.now() - started,
        })
      : FREE_REPORT;
    // The rows were collected and the write failed: the checkpoint stays put so
    // the next run re-requests the same window rather than skipping it.
    await recordFailure(
      params.community,
      params.contentType,
      params.threadId,
      message,
      params.baseIntervalMs,
      {
        provider: cursorProvider,
        ...(params.failureThreshold !== undefined
          ? { failureThreshold: params.failureThreshold }
          : {}),
        ...(params.cooldownMs !== undefined ? { cooldownMs: params.cooldownMs } : {}),
        ...(params.circuit ? { circuit: params.circuit } : {}),
        // A failed WRITE is our fault, not the provider's: not counted against it.
        failure: { kind: "persistence" },
      },
    );
    return {
      ...base,
      source,
      rowsReceived: outcome.rowsReceived,
      duplicates: knownCount,
      estimatedCostUsd: report.estimatedCostUsd,
      boundaryFound: knownCount > 0,
      durationMs: Date.now() - started,
      error: message,
    };
  }

  // BILLING IS SOURCE-CONDITIONAL, and this is load-bearing rather than tidy:
  // booking free Arctic Shift rows through the metered ledger would price them
  // at the per-row rate, inflate the estimated spend, and eventually trip the
  // daily budget guard — pausing ingestion because a FREE provider was working
  // too well. The counter that must stay at zero has to actually stay at zero.
  report = metered
    ? await recordMindcaseUsage({
        agent: params.contentType === "POSTS" ? POSTS_AGENT : COMMENTS_AGENT,
        community: params.community,
        threadId: params.threadId,
        rowsReceived: outcome.rowsReceived,
        newItems: outcome.newItems,
        durationMs: Date.now() - started,
      })
    : FREE_REPORT;

  const removals = await recordRemovals(params.contentType, fetched.removedRedditIds, source);

  const newest = newestOf(fresh);
  const recovery = assessRecovery({
    itemCount: items.length,
    newestSeenAt: fetched.newestSeenAt ?? newestOf(items).at,
    lagSeconds: fetched.lagSeconds,
    maxLagSeconds: env.ARCTIC_SHIFT_MAX_LAG_MINUTES * 60,
    staleAfterMs: params.staleAfterMs ?? Number.POSITIVE_INFINITY,
    paginationValid: fetched.paginationValid !== false,
    now,
    catchingUp: fetched.order !== "desc" && fetched.hasMore === true,
  });
  await commitCursor({
    community: params.community,
    contentType: params.contentType,
    threadId: params.threadId,
    newestStoredAt: newest.at,
    newestStoredId: newest.id,
    // Supplied only by a source with a server-side `after`. See the anti-pin
    // note on commitCursor: without it an all-duplicate page stalls the stream.
    ...(fetched.newestSeenAt !== undefined
      ? { newestSeenAt: fetched.newestSeenAt, newestSeenId: fetched.newestSeenId ?? null }
      : {}),
    provider: cursorProvider,
    outcome,
    baseIntervalMs: params.baseIntervalMs,
    isProtected: params.isProtected,
    priority: params.priority,
    ...(params.circuit ? { circuit: { policy: params.circuit, validForRecovery: recovery.valid } } : {}),
  });

  // SHARED COVERAGE, community streams only (a thread snapshot proves nothing
  // about the community's timeline). Best-effort: never fails the sync.
  const covered = resultCoverage(window, fetched);
  if (!params.threadId) {
    if (covered.end > covered.start) {
      await recordCoverage({
        subreddit: params.community,
        contentType: params.contentType,
        provider: source,
        startAt: new Date(covered.start),
        endAt: new Date(covered.end),
        status: "complete",
        items: fresh.length,
        pages: fetched.pages ?? 1,
      });
    }
    if (covered.gap) {
      await recordCoverage({
        subreddit: params.community,
        contentType: params.contentType,
        provider: source,
        startAt: new Date(covered.gap.start),
        endAt: new Date(covered.gap.end),
        status: "missing",
        reason: covered.gap.reason,
      });
    }
  }

  return {
    ...base,
    coverage: { start: covered.start, end: covered.end, complete: covered.complete },
    validForRecovery: recovery.valid,
    recoveryReason: recovery.reason,
    removals,
    pages: fetched.pages ?? 1,
    lagSeconds: fetched.lagSeconds,
    hasMore: fetched.hasMore ?? false,
    newestSeenAt: fetched.newestSeenAt ?? null,
    rowsReceived: outcome.rowsReceived,
    newItems: outcome.newItems,
    duplicates: knownCount,
    storedPosts: stored.posts,
    storedComments: stored.comments,
    estimatedCostUsd: report.estimatedCostUsd + (fetched.chargedUsd ?? 0),
    boundaryFound: knownCount > 0,
    durationMs: Date.now() - started,
  };
}

/**
 * Where the NEXT page of a catch-up walk should start, or null to stop.
 *
 * Pure, and separated out because the interesting case is the one that looks
 * like the boring case. A full page whose rows are all already stored is not a
 * quiet stream — it is the overlap window being wider than a page — and the
 * difference between continuing and stopping there is the difference between a
 * stream that keeps up and one that wedges permanently while reporting itself
 * healthy.
 *
 * The rules, in order:
 *   - a SHORT page means the window is exhausted: stop, we are current.
 *   - no reported position means the source cannot be paged at all: stop.
 *   - a position that does not move strictly forward: stop, or the walk spins.
 *   - otherwise continue from where this page actually ended, regardless of how
 *     many of its rows were new.
 */
export function nextCatchUpPosition(page: {
  hasMore: boolean;
  newItems: number;
  newestSeenAt: Date | null;
  position: Date | undefined;
}): Date | null {
  if (!page.hasMore) return null;
  if (!page.newestSeenAt) return null;
  if (page.position && page.newestSeenAt.getTime() <= page.position.getTime()) return null;
  return page.newestSeenAt;
}

/**
 * Run a stream forward until it is current, or until the page budget runs out.
 *
 * WHY A LOOP OF WHOLE SYNCS rather than a loop of fetches inside one sync. Each
 * pass is a complete fetch -> persist -> checkpoint cycle, so the contract that
 * the checkpoint never moves ahead of durable data holds for EVERY page, not
 * just the last one. A worker killed halfway through a catch-up keeps every
 * page it already stored and resumes from exactly there; a single sync that
 * paged internally and committed once at the end would lose the whole run.
 *
 * WHY IT IS BOUNDED. A worker that was off for hours has a backlog wider than
 * one page, and `hasMore` will keep being true until it is cleared. Without a
 * cap this becomes an unbounded loop that holds the tick open indefinitely and
 * hammers a free community service to do it. With the cap, a long outage is
 * worked off progressively across consecutive ticks — slower to converge, but
 * it always terminates and the next tick always gets a turn.
 *
 * A pass that stores nothing new ends the loop too: if a full page was entirely
 * duplicates the checkpoint has still advanced past it (see the anti-pin note
 * on commitCursor), so continuing would only re-walk ground already covered.
 */
async function runSyncUntilCurrent(
  params: Parameters<typeof runSync>[0] & { maxPages?: number },
): Promise<SyncResult[]> {
  const maxPages = Math.max(1, params.maxPages ?? 1);
  const results: SyncResult[] = [];
  let cursorPosition: Date | undefined;

  for (let page = 0; page < maxPages; page += 1) {
    const result = await runSync({
      ...params,
      // The first pass starts from the durable checkpoint (minus the overlap);
      // every later pass starts where the previous page actually ended.
      ...(cursorPosition ? { afterOverride: cursorPosition } : {}),
    });
    results.push(result);

    if (result.error) break;

    const next = nextCatchUpPosition({
      hasMore: result.hasMore,
      newItems: result.newItems,
      newestSeenAt: result.newestSeenAt,
      position: cursorPosition,
    });
    if (!next) break;
    cursorPosition = next;
  }

  return results;
}

export {
  runSync,
  runSyncUntilCurrent,
  recordFailure,
  commitCursor,
  partitionNew,
  newestOf,
  PROVIDER,
};

/** The mandatory per-sync log line. Credential-free by construction. */
export function logSync(stream: string, marketOpen: boolean, result: SyncResult): void {
  const efficiency =
    result.rowsReceived > 0 ? Math.round((result.newItems / result.rowsReceived) * 100) : 0;

  console.log(
    `[reddit/${stream} sync] source=${result.source}` +
      (result.role === "probe" ? " role=probe" : "") +
      (result.pages && result.pages > 1 ? ` pages=${result.pages}` : "") +
      ` community=${result.community}` +
      (result.threadId ? ` thread=${result.threadId}` : "") +
      (result.lagSeconds !== null ? ` lagSeconds=${result.lagSeconds}` : "") +
      ` marketOpen=${marketOpen}` +
      ` requested=${result.requested} rowsReceived=${result.rowsReceived}` +
      ` new=${result.newItems} duplicates=${result.duplicates}` +
      ` estimatedCost=${formatUsd(result.estimatedCostUsd)}` +
      ` efficiency=${efficiency}%` +
      ` boundaryFound=${result.boundaryFound}` +
      ` durationMs=${result.durationMs}` +
      (result.error ? ` error="${result.error.slice(0, 120)}"` : ""),
  );
}

/** Interval for the comment stream, from the market's actual state. */
export function commentIntervalMs(marketOpen: boolean): number {
  const minutes = marketOpen
    ? env.REDDIT_COMMENTS_MARKET_OPEN_INTERVAL_MINUTES
    : env.REDDIT_COMMENTS_MARKET_CLOSED_INTERVAL_MINUTES;
  return minutes * 60_000;
}

export function postsIntervalMs(): number {
  return env.REDDIT_POSTS_INTERVAL_MINUTES * 60_000;
}
