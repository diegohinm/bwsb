import { prisma } from "../../../lib/prisma.js";

/**
 * SHARED COVERAGE — which parts of a stream's timeline are PROVEN collected.
 *
 * A checkpoint is a position, not a proof: a provider that returns some recent
 * rows moves its checkpoint past everything before them whether or not that
 * earlier content was ever fetched. Coverage rows record what each persisted
 * page actually proves, independent of which provider wrote it, so
 *   - a provider switch can see where the previous provider's proof ended;
 *   - historical recovery plans from the holes, not from a guess;
 *   - "complete" is claimed only for ranges a page exhausted.
 *
 * Writes are BEST-EFFORT: a coverage failure is logged and never fails the
 * ingestion cycle that already stored the rows.
 */

export type CoverageStatus = "complete" | "partial" | "missing" | "unverified";
export type CoverageOrigin = "live" | "recovery" | "cold_start";
export type StreamKind = "POSTS" | "COMMENTS";

export type Interval = { start: number; end: number };

export type CoverageRecord = {
  subreddit: string;
  contentType: StreamKind;
  provider: string;
  startAt: Date;
  endAt: Date;
  status: CoverageStatus;
  origin?: CoverageOrigin;
  items?: number;
  pages?: number;
  reason?: string;
};

/** Sort and merge overlapping/adjacent intervals. Pure. */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals
    .filter((i) => Number.isFinite(i.start) && Number.isFinite(i.end) && i.end > i.start)
    .map((i) => ({ ...i }))
    .sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const cur of sorted) {
    const last = out[out.length - 1];
    if (last && cur.start <= last.end) last.end = Math.max(last.end, cur.end);
    else out.push(cur);
  }
  return out;
}

/** The parts of `range` not covered by `covered`. Pure. */
export function subtractIntervals(range: Interval, covered: readonly Interval[]): Interval[] {
  const gaps: Interval[] = [];
  let cursor = range.start;
  for (const c of mergeIntervals(covered)) {
    if (c.end <= cursor) continue;
    if (c.start >= range.end) break;
    if (c.start > cursor) gaps.push({ start: cursor, end: Math.min(c.start, range.end) });
    cursor = Math.max(cursor, c.end);
    if (cursor >= range.end) break;
  }
  if (cursor < range.end) gaps.push({ start: cursor, end: range.end });
  return gaps;
}

/**
 * Missing ranges inside [from, to), newest first, each tagged with its
 * recovery priority: 0 for anything inside the latest `urgentHours` (the 24 h
 * windows and the previous 24 h used for mention growth), 1 for the rest.
 * Gaps that straddle the boundary are split. Pure.
 */
export function planMissingRanges(params: {
  from: Date;
  to: Date;
  complete: readonly Interval[];
  urgentHours?: number;
}): { start: Date; end: Date; priority: 0 | 1 }[] {
  const urgentFrom = params.to.getTime() - (params.urgentHours ?? 48) * 3_600_000;
  const gaps = subtractIntervals({ start: params.from.getTime(), end: params.to.getTime() }, params.complete);
  const out: { start: Date; end: Date; priority: 0 | 1 }[] = [];
  for (const g of gaps) {
    if (g.end <= urgentFrom) out.push({ start: new Date(g.start), end: new Date(g.end), priority: 1 });
    else if (g.start >= urgentFrom) out.push({ start: new Date(g.start), end: new Date(g.end), priority: 0 });
    else {
      out.push({ start: new Date(urgentFrom), end: new Date(g.end), priority: 0 });
      out.push({ start: new Date(g.start), end: new Date(urgentFrom), priority: 1 });
    }
  }
  return out.sort((a, b) => a.priority - b.priority || b.end.getTime() - a.end.getTime());
}

/** Persist one coverage row. Never throws. */
export async function recordCoverage(record: CoverageRecord): Promise<void> {
  if (record.endAt.getTime() < record.startAt.getTime()) return;
  try {
    await prisma.redditCoverageInterval.create({
      data: {
        subreddit: record.subreddit,
        contentType: record.contentType,
        provider: record.provider,
        startAt: record.startAt,
        endAt: record.endAt,
        status: record.status,
        origin: record.origin ?? "live",
        items: record.items ?? 0,
        pages: record.pages ?? 0,
        ...(record.reason ? { reason: record.reason.slice(0, 300) } : {}),
      },
    });
  } catch (err) {
    console.warn(
      "[reddit-coverage] could not record coverage (ingestion unaffected):",
      err instanceof Error ? err.message.split("\n")[0] : err,
    );
  }
}

/** Complete/partial ranges overlapping [from, to), for gap planning. */
export async function readCoveredIntervals(params: {
  subreddit: string;
  contentType: StreamKind;
  from: Date;
  to: Date;
  statuses?: CoverageStatus[];
}): Promise<Interval[]> {
  const rows = await prisma.redditCoverageInterval.findMany({
    where: {
      subreddit: params.subreddit,
      contentType: params.contentType,
      status: { in: params.statuses ?? ["complete"] },
      endAt: { gt: params.from },
      startAt: { lt: params.to },
    },
    select: { startAt: true, endAt: true },
    orderBy: { startAt: "asc" },
    take: 50_000,
  });
  return rows.map((r) => ({ start: r.startAt.getTime(), end: r.endAt.getTime() }));
}

/** End of the newest COMPLETE coverage for a stream, any provider. Null when unknown. */
export async function latestCompleteCoverageEnd(subreddit: string, contentType: StreamKind): Promise<Date | null> {
  try {
    const row = await prisma.redditCoverageInterval.findFirst({
      where: { subreddit, contentType, status: "complete" },
      orderBy: { endAt: "desc" },
      select: { endAt: true },
    });
    return row?.endAt ?? null;
  } catch {
    return null;
  }
}

/** Known holes (status missing) for a stream, newest first. */
export async function readKnownGaps(subreddit: string, contentType: StreamKind, limit = 50) {
  return prisma.redditCoverageInterval.findMany({
    where: { subreddit, contentType, status: "missing" },
    orderBy: { endAt: "desc" },
    take: limit,
    select: { provider: true, startAt: true, endAt: true, reason: true, origin: true, createdAt: true },
  });
}
