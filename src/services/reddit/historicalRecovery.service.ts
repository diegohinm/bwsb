import { prisma } from "../../lib/prisma.js";
import { saveSocialItems } from "../../repositories/socialSnapshots.repository.js";
import { getArcticShiftSource, type ArcticShiftSocialSource } from "../social/providers/arcticShiftSocialData.provider.js";
import { partitionNew } from "./redditSync.service.js";
import { estimateUnitsCostUsd, isOperationEligible, REDDIT_SOURCE_CATALOG, type RedditSourceId } from "./sources/catalog.js";
import { planMissingRanges, readCoveredIntervals, recordCoverage, type StreamKind } from "./sources/coverage.js";
import { configurationBlocker, getRedditSourcesConfig } from "./sources/sourceConfig.js";

/**
 * HISTORICAL RECOVERY — separate from live ingestion, never automatic.
 *
 * Live ingestion never backfills: a cold start beyond the catch-up floor is
 * recorded as a coverage GAP (reddit_coverage_intervals, status 'missing').
 * This service is how such gaps are filled, deliberately:
 *
 *   - DRY RUN by default: plans the missing ranges (latest 48 h first), and
 *     estimates requests and cost, without a single provider call or write.
 *   - LIMITED: a hard request cap per run; stops cleanly when it is reached.
 *   - RESUMABLE: progress (cursor_at, requests, items) lives on a
 *     reddit_recovery_jobs row; a later run continues from there.
 *   - FREE ONLY unless REDDIT_PAID_BACKFILL_ENABLED — and even then only a
 *     provider whose `historicalWindow` contract has been verified, which today
 *     is none of the paid ones. No automatic paid backfill, ever.
 */

/** Measured 2026-12-01..16 (diagnostic): ≈171 posts/day, ≈1,995 comments/day. */
const FALLBACK_DAILY_VOLUME: Record<StreamKind, number> = { POSTS: 171, COMMENTS: 1_995 };

export type RecoveryRange = { start: Date; end: Date; priority: 0 | 1 };

export type RecoveryPlan = {
  subreddit: string;
  contentType: StreamKind;
  provider: RedditSourceId;
  from: Date;
  to: Date;
  ranges: RecoveryRange[];
  missingHours: number;
  estItems: number;
  estRequests: number;
  estCostUsd: number;
  volumeBasis: string;
  blocker: string | null;
  /** True when `from` was moved up to the retention floor (see retentionFloor). */
  clampedToRetention: boolean;
};

/**
 * RECOVERY CANNOT BYPASS RETENTION. Nothing older than the rolling Reddit
 * retention window is planned or fetched: it would be stored only to be
 * deleted by the next retention run (retention keys on publication time).
 */
export function retentionFloor(now: Date): Date {
  return new Date(now.getTime() - getRedditSourcesConfig().retention.days * 86_400_000);
}

/** Which provider may recover history, or why none may. */
export function recoveryProviderBlocker(provider: RedditSourceId): string | null {
  const config = getRedditSourcesConfig();
  if (!config.backfill.enabled) return "REDDIT_BACKFILL_ENABLED=false";
  if (!isOperationEligible(provider, "historicalWindow")) return `${provider}: historical window contract not verified`;
  const configured = configurationBlocker(config, provider);
  if (configured) return `${provider}: ${configured}`;
  if (REDDIT_SOURCE_CATALOG[provider].paid && !config.backfill.paidEnabled) {
    return `${provider} is paid and REDDIT_PAID_BACKFILL_ENABLED=false`;
  }
  return null;
}

async function dailyVolume(subreddit: string, contentType: StreamKind, now: Date): Promise<{ perDay: number; basis: string }> {
  try {
    const since = new Date(now.getTime() - 7 * 86_400_000);
    const where = { subreddit, postedAt: { gte: since, lt: now } };
    const count =
      contentType === "POSTS" ? await prisma.socialPosts.count({ where }) : await prisma.socialComments.count({ where });
    if (count > 0) return { perDay: count / 7, basis: `stored rows, last 7 days (${count})` };
  } catch {
    // fall through to the measured constant
  }
  return { perDay: FALLBACK_DAILY_VOLUME[contentType], basis: "measured 2026-12-01..16 average" };
}

export async function planRecovery(params: {
  subreddit: string;
  contentType: StreamKind;
  from: Date;
  to: Date;
  provider?: RedditSourceId;
  now?: Date;
}): Promise<RecoveryPlan> {
  const provider = params.provider ?? "arctic_shift";
  const floor = retentionFloor(params.now ?? new Date());
  const clampedToRetention = params.from.getTime() < floor.getTime();
  const from = clampedToRetention ? floor : params.from;
  const complete =
    from.getTime() < params.to.getTime()
      ? await readCoveredIntervals({
          subreddit: params.subreddit,
          contentType: params.contentType,
          from,
          to: params.to,
        }).catch(() => [])
      : [];
  const ranges = from.getTime() < params.to.getTime() ? planMissingRanges({ from, to: params.to, complete }) : [];
  const missingMs = ranges.reduce((sum, r) => sum + (r.end.getTime() - r.start.getTime()), 0);
  const volume = await dailyVolume(params.subreddit, params.contentType, params.now ?? new Date());
  const estItems = Math.ceil((missingMs / 86_400_000) * volume.perDay);
  const pageSize =
    (params.contentType === "POSTS"
      ? REDDIT_SOURCE_CATALOG[provider].pageSize.posts
      : REDDIT_SOURCE_CATALOG[provider].pageSize.comments) ?? 25;
  const estRequests = Math.ceil(estItems / pageSize) + ranges.length;
  return {
    subreddit: params.subreddit,
    contentType: params.contentType,
    provider,
    from,
    to: params.to,
    ranges,
    missingHours: Math.round((missingMs / 3_600_000) * 10) / 10,
    estItems,
    estRequests,
    estCostUsd: estimateUnitsCostUsd(provider, estRequests),
    volumeBasis: volume.basis,
    blocker: recoveryProviderBlocker(provider),
    clampedToRetention,
  };
}

export type RecoveryRunResult = {
  jobId: string;
  status: "completed" | "paused" | "failed";
  requestsMade: number;
  itemsStored: number;
  cursorAt: string | null;
  error?: string;
};

/**
 * Execute (or resume) one recovery job against the free archive. Ascending
 * pages from `cursor_at`, each one persisted before the cursor moves, so a
 * killed run loses at most one page.
 */
export async function runRecoveryJob(params: {
  jobId: string;
  maxRequests: number;
  source?: Pick<ArcticShiftSocialSource, "fetchPosts" | "fetchComments">;
}): Promise<RecoveryRunResult> {
  const job = await prisma.redditRecoveryJob.findUniqueOrThrow({ where: { id: params.jobId } });
  const provider = job.provider as RedditSourceId;
  const blocker = recoveryProviderBlocker(provider);
  if (blocker) throw new Error(`Recovery refused: ${blocker}`);
  if (provider !== "arctic_shift") throw new Error(`Recovery refused: no historical adapter for ${provider}`);
  if (job.dryRun) throw new Error("Recovery refused: the job was created as a dry run; create an executable job.");

  const source = params.source ?? getArcticShiftSource();
  const kind = job.contentType as StreamKind;
  let cursor = job.cursorAt ?? job.rangeStart;
  // A job planned earlier may have aged past the retention floor since.
  const floor = retentionFloor(new Date());
  if (cursor.getTime() < floor.getTime()) cursor = floor;
  let requests = 0;
  let stored = 0;
  await prisma.redditRecoveryJob.update({ where: { id: job.id }, data: { status: "running" } });

  try {
    while (requests < params.maxRequests && cursor.getTime() < job.rangeEnd.getTime()) {
      const page =
        kind === "POSTS"
          ? await source.fetchPosts({ community: job.subreddit, after: cursor, before: job.rangeEnd, limit: 100 })
          : await source.fetchComments({ community: job.subreddit, after: cursor, before: job.rangeEnd, limit: 100 });
      requests += 1;
      const { fresh } = await partitionNew(page.items, kind);
      if (fresh.length > 0) {
        const saved = await saveSocialItems(fresh);
        stored += saved.posts + saved.comments;
      }
      const reachedEnd = !page.hasMore || !page.newestSeenAt || page.newestSeenAt.getTime() <= cursor.getTime();
      const next = reachedEnd ? job.rangeEnd : page.newestSeenAt!;
      await recordCoverage({
        subreddit: job.subreddit,
        contentType: kind,
        provider,
        startAt: cursor,
        endAt: next,
        status: "complete",
        origin: "recovery",
        items: fresh.length,
        pages: 1,
      });
      cursor = next;
      await prisma.redditRecoveryJob.update({
        where: { id: job.id },
        data: { cursorAt: cursor, requestsMade: { increment: 1 }, itemsStored: { increment: fresh.length } },
      });
    }
    const done = cursor.getTime() >= job.rangeEnd.getTime();
    await prisma.redditRecoveryJob.update({
      where: { id: job.id },
      data: { status: done ? "completed" : "paused", ...(done ? { finishedAt: new Date() } : {}) },
    });
    return { jobId: job.id, status: done ? "completed" : "paused", requestsMade: requests, itemsStored: stored, cursorAt: cursor.toISOString() };
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 500) : String(err);
    await prisma.redditRecoveryJob.update({ where: { id: job.id }, data: { status: "failed", error: message } }).catch(() => undefined);
    return { jobId: job.id, status: "failed", requestsMade: requests, itemsStored: stored, cursorAt: cursor.toISOString(), error: message };
  }
}

/** Persist a plan as executable jobs (one per missing range, 48 h first). */
export async function createRecoveryJobs(plan: RecoveryPlan, options: { maxRequests: number; dryRun: boolean }) {
  if (plan.blocker && !options.dryRun) throw new Error(`Recovery refused: ${plan.blocker}`);
  const ids: string[] = [];
  for (const range of plan.ranges) {
    const row = await prisma.redditRecoveryJob.create({
      data: {
        subreddit: plan.subreddit,
        contentType: plan.contentType,
        provider: plan.provider,
        rangeStart: range.start,
        rangeEnd: range.end,
        status: "planned",
        dryRun: options.dryRun,
        maxRequests: options.maxRequests,
        priority: range.priority,
        estRequests: Math.ceil(plan.estRequests * ((range.end.getTime() - range.start.getTime()) / Math.max(1, plan.missingHours * 3_600_000))),
      },
      select: { id: true },
    });
    ids.push(row.id);
  }
  return ids;
}
