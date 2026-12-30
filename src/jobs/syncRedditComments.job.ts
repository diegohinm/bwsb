import { env } from "../config/env.js";
import {
  activeCommunities,
  canRunRedditIngestion,
  runtimeConfigStatus,
} from "../services/reddit/redditRuntimeConfig.js";
import { prisma } from "../lib/prisma.js";
import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
import { getUsMarketSessionStatus } from "../services/market/usMarketCalendar.js";
import { boundsForComments, intervalForPriority } from "../services/reddit/redditSyncPlan.js";
import {
  commentIntervalMs,
  checkSyncAttempts,
  logSync,
  recordProviderHealth,
  runSync,
} from "../services/reddit/redditSync.service.js";
import {
  benchPrimaryIfLagging,
  circuitPolicyFor,
  describePlan,
  fetchForSource,
  FALLBACK_SOURCE,
  gateFor,
  overlapSecondsFor,
  planStream,
  PRIMARY_SOURCE,
  streamIsDue,
} from "../services/reddit/redditSourceRouter.js";
import { runPlannedStream } from "../services/reddit/streamRunner.js";
import { recordCoverage } from "../services/reddit/sources/coverage.js";
import type { FailureKind } from "../services/reddit/sources/circuitBreaker.js";
import { getRedditSourcesConfig } from "../services/reddit/sources/sourceConfig.js";
import { meteredRedditFetcher } from "../services/reddit/meteredRedditFetcher.js";
import { DAILY_DISCUSSION_WINDOW_HOURS } from "../services/social/dailyDiscussion.service.js";

/**
 * WORKER JOB — incremental comment sync.
 *
 * "EVERY MINUTE" MEANS AN INCREMENTAL ATTEMPT ON A FEW THREADS, not a reload of
 * r/wallstreetbets. The distinction is the entire budget: a subreddit-wide
 * comment crawl at 50 rows a minute is 72,000 billable rows a day, about $360.
 * What actually happens per minute is a small request against the handful of
 * threads people are currently writing in, sized from what the last one yielded.
 *
 * TWO SHAPES, BECAUSE THE TWO SOURCES BILL DIFFERENTLY.
 *
 * The PRIMARY archive is free and supports an ascending, community-wide `after`
 * query, so one request per tick returns every new comment in the community
 * regardless of which thread it landed in. That is both cheaper — one request
 * instead of one per thread — and strictly more complete, because it cannot
 * miss a conversation that was never picked for a rotation.
 *
 * The METERED fallback bills per row and its comments agent takes a thread URL,
 * so a community-wide crawl there would return whatever the crawler found
 * across every thread, most of it from conversations nobody is reading, at the
 * same price per row as the megathread. Naming the thread is what makes a
 * one-minute cadence affordable on that path — so the rotation below survives
 * as the FALLBACK shape only.
 *
 * PRIORITIES, because not every thread deserves every minute:
 *   P0  the live Daily / Tomorrow / Weekend megathread — every tick
 *   P1  recent posts with real comment activity
 *   P2  everything else recent
 * and a thread that returns nothing for several runs leaves the rotation
 * entirely (see redditSyncPlan.shouldRetire). Without that the sweep would grow
 * without bound as threads accumulate, and the bill with it.
 */

type CommentTarget = {
  community: string;
  /** Reddit's bare post id — what the comments URL is built from. */
  threadId: string;
  priority: number;
  /** Megathreads are never retired for going quiet overnight. */
  isProtected: boolean;
};

/** Why a candidate thread was or was not requested this tick. */
export type ThreadCursorState = "due" | "retired" | "failure_backoff" | "cadence";

/**
 * What the selection saw, so a tick that requests nothing can say WHY.
 *
 * A tick with no due thread is normal on the cadence (every candidate synced
 * fine and is simply not due yet). It is NOT normal when every candidate is
 * waiting out the backoff of its own failed requests: then no comment can be
 * collected at all, and recording that tick as a quiet success hid a comment
 * stream that had failed on every thread (worker_runs 2026-12-21/22: 8 of 8
 * candidate threads failing Mindcase 422, never once synced, while every idle
 * minute in between read `success_without_change`).
 */
export interface TargetSelectionReport {
  /** Distinct recent threads considered (before the per-tick limit). */
  candidates: number;
  /** Not due because their last attempt(s) failed and the retry backoff is running. */
  inFailureBackoff: number;
  /** Not due on the normal cadence after a healthy sync. */
  notDueYet: number;
  retired: number;
  /** Error text recorded on a backed-off cursor (provider message, no secrets). */
  sampleError: string | null;
}

export function emptySelectionReport(): TargetSelectionReport {
  return { candidates: 0, inFailureBackoff: 0, notDueYet: 0, retired: 0, sampleError: null };
}

/** Pure — exported for tests. */
export function classifyThreadCursor(
  cursor: { nextSyncAt: Date | null; isActive: boolean; consecutiveFailures: number } | undefined,
  now: Date,
): ThreadCursorState {
  if (!cursor) return "due"; // never synced — always due
  if (!cursor.isActive) return "retired"; // retired for going quiet
  if (!cursor.nextSyncAt || cursor.nextSyncAt <= now) return "due";
  return cursor.consecutiveFailures > 0 ? "failure_backoff" : "cadence";
}

/**
 * True when a tick requested nothing because EVERY candidate thread is backing
 * off after failures — comment collection is blocked, not quiet. Pure.
 */
export function selectionBlockedByFailures(report: TargetSelectionReport): boolean {
  return report.candidates > 0 && report.inFailureBackoff === report.candidates;
}

/**
 * Which threads to spend on this tick.
 *
 * Ordered by priority and bounded by REDDIT_COMMENT_THREADS_PER_SYNC, so one
 * run's cost is knowable in advance: at most `threads × maxResults` rows.
 *
 * Threads whose cursor says they are not due yet, or have been retired, are
 * excluded here rather than fetched and discarded — the cheapest request is the
 * one never made. `report`, when passed, is filled with why each candidate was
 * or was not selected.
 */
export async function selectCommentTargets(
  community: string,
  limit: number,
  now = new Date(),
  provider: string = FALLBACK_SOURCE,
  report?: TargetSelectionReport,
): Promise<CommentTarget[]> {
  const since = new Date(now.getTime() - DAILY_DISCUSSION_WINDOW_HOURS * 3_600_000);

  const [megathreads, busy, cursors] = await Promise.all([
    // P0 — the live megathreads. `discussionThreadType` was decided once at
    // ingestion, so this is an indexed filter rather than a title match.
    prisma.socialPosts.findMany({
      where: {
        subreddit: community,
        discussionThreadType: { not: null },
        postedAt: { gte: since },
        redditId: { not: null },
      },
      orderBy: { postedAt: "desc" },
      select: { redditId: true, externalId: true, commentCount: true },
      take: 3,
    }),
    // P1/P2 — recent posts, busiest first. Comment count is the provider's own
    // measure of where the conversation is.
    prisma.socialPosts.findMany({
      where: {
        subreddit: community,
        postedAt: { gte: new Date(now.getTime() - 24 * 3_600_000) },
        redditId: { not: null },
      },
      orderBy: [{ commentCount: "desc" }, { postedAt: "desc" }],
      select: { redditId: true, externalId: true, commentCount: true },
      take: limit * 4,
    }),
    prisma.redditIngestionCursor.findMany({
      where: { provider, subreddit: community, contentType: "COMMENTS" },
      select: {
        threadId: true,
        nextSyncAt: true,
        isActive: true,
        consecutiveFailures: true,
        lastErrorMessage: true,
      },
    }),
  ]);

  const state = new Map(cursors.map((c) => [c.threadId, c]));

  const seen = new Set<string>();
  const targets: CommentTarget[] = [];

  const push = (redditId: string | null, priority: number, isProtected: boolean) => {
    const threadId = bareRedditId(redditId);
    if (!threadId || seen.has(threadId)) return;
    seen.add(threadId);
    const cursor = state.get(threadId);
    const verdict = classifyThreadCursor(cursor, now);
    if (report) {
      report.candidates += 1;
      if (verdict === "failure_backoff") {
        report.inFailureBackoff += 1;
        report.sampleError ??= cursor?.lastErrorMessage?.slice(0, 200) ?? null;
      } else if (verdict === "cadence") report.notDueYet += 1;
      else if (verdict === "retired") report.retired += 1;
    }
    if (verdict !== "due") return;
    targets.push({ community, threadId, priority, isProtected });
  };

  for (const post of megathreads) push(post.redditId, 0, true);
  for (const post of busy) {
    push(post.redditId, (post.commentCount ?? 0) >= 25 ? 1 : 2, false);
  }

  return targets.sort((a, b) => a.priority - b.priority).slice(0, limit);
}

/** `t3_1vi969l` → `1vi969l`. The comments URL wants the bare id. */
export function bareRedditId(value: string | null): string | null {
  if (!value) return null;
  const bare = value.replace(/^t\d_/, "").trim();
  return bare.length > 0 ? bare : null;
}

/**
 * Give freshly stored comments their parent thread's classification.
 *
 * The Discussion feed filters `type=daily_discussion` on the comment's OWN
 * `discussion_thread_type` column, deliberately denormalized so the hot query
 * needs no join. A comment written without it is invisible to that filter, so
 * inheriting it is not a nicety — skipping it silently empties the Daily
 * Discussion tab.
 *
 * Runs after persistence and is scoped to rows still missing the value, so it
 * is idempotent and costs nothing on a tick that stored nothing.
 */
async function inheritThreadTypes(threadIds: string[]): Promise<number> {
  if (threadIds.length === 0) return 0;

  return prisma.$executeRaw`
    UPDATE social_comments c
       SET discussion_thread_type = p.discussion_thread_type,
           flair_text = COALESCE(c.flair_text, p.flair_text)
      FROM social_posts p
     WHERE p.reddit_id IS NOT NULL
       AND c.post_external_id IS NOT NULL
       AND regexp_replace(p.reddit_id, '^t[0-9]_', '') = c.post_external_id
       AND c.post_external_id = ANY(${threadIds})
       AND p.discussion_thread_type IS NOT NULL
       AND c.discussion_thread_type IS DISTINCT FROM p.discussion_thread_type`;
}

/**
 * Throws when a run made no request at all because every candidate thread of
 * every routed (non-paused) community is backing off after failures. A run in
 * which any community was merely idle on the cadence is not blocked. Pure —
 * exported for tests.
 */
export function assertCommentCollectionNotBlocked(
  attempted: number,
  blocked: (TargetSelectionReport & { community: string })[],
  routedCommunities: number,
): void {
  if (attempted > 0 || blocked.length === 0 || blocked.length < routedCommunities) return;
  const detail = blocked
    .map(
      (b) =>
        `${b.community}: ${b.inFailureBackoff} of ${b.candidates} candidate thread(s) in failure backoff` +
        (b.sampleError ? ` (last error: ${b.sampleError})` : ""),
    )
    .join("; ");
  throw new Error(
    `Reddit COMMENTS: no request made — every candidate thread is waiting out the backoff of ` +
      `its own failed requests, so no comment can be collected. ${detail}. Check ingestion cursor errors.`,
  );
}

export async function syncRedditComments(): Promise<JobMetadata> {
  const market = getUsMarketSessionStatus();
  const intervalMs = commentIntervalMs(market.isRegularSessionOpen);

  if (!canRunRedditIngestion()) {
    console.warn(
      "[reddit-ingestion] SKIPPED — runtime config unavailable; no upstream requests made.",
    );
    return {
      status: "skipped",
      reason: "runtime config unavailable",
      ...runtimeConfigStatus(),
    };
  }

  const communities = activeCommunities();
  if (communities.length === 0) {
    return { status: "skipped", reason: "no active communities" };
  }

  let rowsReceived = 0;
  let newItems = 0;
  let duplicates = 0;
  let estimatedCostUsd = 0;
  let threadsSynced = 0;
  let failures = 0;
  let lagSeconds: number | null = null;
  const touchedThreads: string[] = [];
  const sources: string[] = [];
  const coverage = [];
  const paused: string[] = [];
  const pauses: string[] = [];
  /** Communities routed to the fallback with no thread due: no request made. */
  const idleFallback: string[] = [];
  /** …of which every candidate thread is backing off after failed requests. */
  const blocked: (TargetSelectionReport & { community: string })[] = [];
  /** …of which no recent post was stored to take threads from at all. */
  const withoutCandidates: string[] = [];
  const plans: string[] = [];
  const notDue: string[] = [];
  const config = getRedditSourcesConfig();

  for (const community of communities) {
    // ONE plan per community per tick, read from durable state: each
    // provider's circuit row, the catalog's capabilities, the configuration
    // and (for paid providers) the shared monthly budget.
    const communityResource = { community, stream: "COMMENTS" as const, threadId: "" };
    const plan = await planStream(communityResource);
    plans.push(describePlan(plan));

    if (!plan.paused && !streamIsDue(plan, intervalMs)) {
      // Not due on the cadence (60 s in market hours, 600 s outside): no request.
      notDue.push(community);
      continue;
    }

    if (!plan.paused) {
      // ── COMMUNITY-WIDE ─────────────────────────────────────────────────
      // One walk returns every new comment in the community regardless of
      // which thread it landed in: cheaper in requests and strictly more
      // complete than any thread rotation. Probe (if any) first, then serve.
      const ran = await runPlannedStream({
        plan,
        baseIntervalMs: intervalMs,
        marketOpen: market.isRegularSessionOpen,
        logStream: "comments",
        deps: { metered: meteredRedditFetcher },
      });
      sources.push(...ran.sources);
      coverage.push(...ran.coverage);
      for (const result of ran.results) {
        if (result.lagSeconds !== null) lagSeconds = result.lagSeconds;
        rowsReceived += result.rowsReceived;
        newItems += result.newItems;
        duplicates += result.duplicates;
        estimatedCostUsd += result.estimatedCostUsd;
        if (result.error) failures += 1;
        else threadsSynced += 1;
      }

      const lastPrimary = [...ran.results].reverse().find((r) => r.source === PRIMARY_SOURCE);
      if (lastPrimary && !lastPrimary.error) {
        await benchPrimaryIfLagging({ resource: communityResource, lagSeconds: lastPrimary.lagSeconds });
      }

      // A community-wide sweep does not know which threads it touched, so every
      // recently-active thread is offered to the inheritance pass. That query is
      // scoped to rows still missing the value, so a wider list costs nothing.
      if (ran.storedComments > 0) {
        const recent = await selectCommentTargets(community, 25, new Date(), PRIMARY_SOURCE);
        touchedThreads.push(...recent.map((t) => t.threadId));
      }
      continue;
    }

    // ── NOTHING CAN SERVE THE COMMUNITY FEED ──────────────────────────────
    // Per-thread collection is a DEGRADED mode (it only sees the threads it
    // picks) and, on paid providers, it bills per thread. It runs only when
    // explicitly enabled, and is recorded as PARTIAL coverage.
    const threadPlan = config.threadCommentsFallbackEnabled
      ? await planStream(communityResource, { threadScoped: true })
      : null;
    const threadSource = threadPlan?.decision.serve ?? null;
    if (!threadPlan || !threadSource) {
      console.warn(
        `[reddit/comments sync] PAUSED community=${community} reason=${plan.decision.reason} ` +
          `skipped=${plan.decision.skipped.map((x) => `${x.id}:${x.reason}`).join(",")}` +
          (config.threadCommentsFallbackEnabled ? "" : " (per-thread fallback disabled)") +
          `. No upstream request made; the API keeps serving stored data.`,
      );
      paused.push(community);
      pauses.push(`${community}: ${plan.decision.reason}, next probe after ${plan.retryAt ?? "cooldown"}`);
      continue;
    }
    plans.push(`thread-mode ${describePlan(threadPlan)}`);

    const selection = emptySelectionReport();
    const targets = await selectCommentTargets(
      community,
      env.REDDIT_COMMENT_THREADS_PER_SYNC,
      new Date(),
      threadSource,
      selection,
    );

    // `sources` lists the providers this run actually REQUESTED. With no
    // thread due (or none stored — posts ingestion down too) no request is
    // made at all, and naming the provider would make a run that asked nobody
    // read as "collected via X" (worker_runs 2026-12-21).
    if (targets.length === 0) {
      idleFallback.push(community);
      if (selectionBlockedByFailures(selection)) blocked.push({ community, ...selection });
      else if (selection.candidates === 0) withoutCandidates.push(community);
      continue;
    }
    sources.push(threadSource);

    const decision = { source: threadSource, reason: "primary-benched" as const, isProbe: false };
    const gate = gateFor(threadSource, "comments:postComments", config);
    let threadOk = 0;
    let lastFailure: FailureKind | undefined;
    for (const target of targets) {
      const resource = {
        community: target.community,
        stream: "COMMENTS" as const,
        threadId: target.threadId,
      };
      const result = await runSync({
        community: target.community,
        contentType: "COMMENTS",
        threadId: target.threadId,
        priority: target.priority,
        isProtected: target.isProtected,
        // Scaled by priority: the megathread gets the full cadence, quieter
        // threads get a fraction of it, so the bill does not multiply by the
        // number of threads in the rotation.
        baseIntervalMs: intervalForPriority(intervalMs, target.priority),
        bounds: boundsForComments(),
        source: threadSource,
        overlapSeconds: overlapSecondsFor(threadSource),
        fetch: (maxResults, window) =>
          fetchForSource({
            decision,
            resource,
            maxResults,
            window,
            deps: { metered: meteredRedditFetcher, gate, maxPages: 1 },
          }),
      });

      logSync("comments", market.isRegularSessionOpen, result);
      rowsReceived += result.rowsReceived;
      newItems += result.newItems;
      duplicates += result.duplicates;
      estimatedCostUsd += result.estimatedCostUsd;
      if (result.error) {
        failures += 1;
        lastFailure = result.failureKind;
      } else {
        threadsSynced += 1;
        threadOk += 1;
      }
      if (result.storedComments > 0) touchedThreads.push(target.threadId);
    }

    // The provider's health for this stream lives on its community-level row,
    // so a provider failing on every thread opens its circuit like any other.
    await recordProviderHealth({
      community,
      contentType: "COMMENTS",
      provider: threadSource,
      ok: threadOk > 0,
      failure: { kind: lastFailure ?? "unknown" },
      policy: circuitPolicyFor(config),
    });
    if (threadOk > 0) {
      await recordCoverage({
        subreddit: community,
        contentType: "COMMENTS",
        provider: threadSource,
        startAt: new Date(Date.now() - intervalMs),
        endAt: new Date(),
        status: "partial",
        items: newItems,
        reason: `per-thread mode: ${threadOk} of ${targets.length} thread(s) only, not the community feed`,
      });
    }
  }

  // Classification inheritance is an optimization of a read, not a record of
  // anything — a failure here must not undo comments that are already stored.
  let reclassified = 0;
  try {
    reclassified = await inheritThreadTypes(touchedThreads);
  } catch (err) {
    console.error("[reddit/comments sync] thread-type inheritance failed:", err);
  }

  const attempted = threadsSynced + failures;
  const attempts = checkSyncAttempts("COMMENTS", attempted, failures, pauses);
  // NOTHING REQUESTED BECAUSE EVERYTHING IS FAILING is a failure, not a quiet
  // tick. Thrown (recorded as `error`) exactly like "all attempts failed": the
  // two are the same state seen one minute apart — the failing threads are
  // merely waiting out their backoff. A tick whose threads are simply not due
  // on the cadence still records success_without_change.
  assertCommentCollectionNotBlocked(attempted, blocked, communities.length - paused.length);

  const quiet = newItems === 0;
  return {
    ...attempts,
    ...(quiet ? { status: "success_without_change" as const } : {}),
    communities,
    sources,
    plans,
    ...(notDue.length > 0 ? { notDueOnCadence: notDue } : {}),
    coverage,
    ...(paused.length > 0 ? { paused } : {}),
    ...(idleFallback.length > 0 ? { fallbackWithoutTargets: idleFallback } : {}),
    ...(withoutCandidates.length > 0
      ? { reason: "no stored post from the last 24h to collect comments from", withoutCandidates }
      : {}),
    ...(lagSeconds !== null ? { archiveLagSeconds: lagSeconds } : {}),
    marketOpen: market.isRegularSessionOpen,
    marketHoliday: market.holiday,
    intervalMinutes: intervalMs / 60_000,
    threadsSynced,
    rowsReceived,
    newItems,
    duplicates,
    reclassified,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
    efficiencyPercent: rowsReceived > 0 ? Math.round((newItems / rowsReceived) * 100) : 0,
  };
}

if (isMainModule(import.meta.url)) {
  await runJobAsScript("syncRedditComments", syncRedditComments);
}
