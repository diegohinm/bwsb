import { DEFAULT_ACTIVE_COMMUNITY } from "../../config/redditCommunities.js";
import { prisma } from "../../lib/prisma.js";
import { PULSE_TIMEFRAME_MS } from "../social/socialData.types.js";

export const tapeConfig = {
  limit: 20, period: PULSE_TIMEFRAME_MS["24h"], growth: 100,
  currentMinimum: 30, previousMinimum: 10, showNew: true,
};

export function momentum(current: number, previous: number | null, config = tapeConfig) {
  const growth = previous && previous > 0 ? (current - previous) * 100 / previous : null;
  return {
    previousMentions: previous,
    mentionGrowthPct: growth,
    isNew: config.showNew && previous === 0 && current > 0,
    isHot: growth !== null && growth >= config.growth && current >= config.currentMinimum &&
      previous !== null && previous >= config.previousMinimum,
  };
}

type Page = { community: string; start: number; end: number; complete: boolean };

// Only an exhausted page establishes a frontier. Full catch-up pages can
// bridge the history leading to it, but a gap invalidates the comparison.
export function coverage(pages: Page[][], now: number) {
  const streams = pages.map(stream => stream.filter(p => p.community === DEFAULT_ACTIVE_COMMUNITY &&
    p.start < p.end && p.end <= now).sort((a,b) => b.end - a.end));
  const end = Math.min(...streams.map(s => s.find(p => p.complete)?.end ?? 0));
  const complete = end > 0 && streams.every(stream => {
    let edge = end;
    for (const p of stream) {
      if (p.end < edge) break;
      edge = Math.min(edge, p.start);
    }
    return edge <= end - 2 * tapeConfig.period;
  });
  return { end, complete };
}

export async function readCoverage(now: number) {
  const pages = await Promise.all(["syncRedditPosts", "syncRedditComments"].map(async jobName => {
    const runs = await prisma.workerRuns.findMany({
      where: { jobName, status: { in: ["success", "success_without_change"] },
        createdAt: { gte: new Date(now - 3 * tapeConfig.period) } },
      select: { metadata: true },
    });
    return runs.flatMap(r => (r.metadata as { coverage?: Page[] } | null)?.coverage ?? []);
  }));
  return coverage(pages, now);
}

export type TapeWindow = {
  asOf: string | null;
  previous: Record<string, number> | null;
  empty: boolean;
};

// Use the scheduled job's existing JSON cache. Never mix a new ranking
// with counts from an older run, including during publication.
export async function readTapeWindow(snapshotAt: string) {
  const run = await prisma.workerRuns.findFirst({
    where: { jobName: "refreshTickerStrip", status: { in: ["success", "success_without_change"] } },
    orderBy: { createdAt: "desc" }, select: { metadata: true },
  });
  const result = run?.metadata as { snapshotAt?: string; tape?: TapeWindow } | null;
  if (result?.tape?.empty && result.snapshotAt && result.snapshotAt >= snapshotAt) return result.tape;
  return result?.snapshotAt === snapshotAt ? result.tape : undefined;
}
