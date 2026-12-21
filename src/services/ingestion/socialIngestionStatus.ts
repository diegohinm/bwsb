import type { WorkerRunRow } from "../../repositories/workerRuns.repository.js";

/**
 * WHICH PROVIDER IS ACTUALLY COLLECTING REDDIT DATA — answered from evidence.
 *
 * WHAT WAS WRONG. `/api/ingestion/status` reported `configuredSocialProvider`
 * and the `social` block from `SOCIAL_DATA_PROVIDER` (default "mock"). That
 * variable stopped selecting the ingestion source when the Reddit source
 * router became the only collector (services/reddit/redditSourceRouter.ts:
 * primary Arctic Shift, metered Mindcase fallback behind
 * MINDCASE_FALLBACK_ENABLED). So the status said "mock" while every sync run,
 * every snapshot and every API response said "arctic_shift" — two truths again.
 *
 * WHAT THIS DOES. The provider is taken from what the WORKER recorded: the
 * `sources` of its newest Reddit sync runs, then the provider of the newest
 * pulse snapshot. The API's own routing configuration is reported beside it,
 * labelled as this process's view — the worker runs with its own environment,
 * so the API can describe its configuration but cannot vouch for the worker's.
 * When evidence and configuration disagree, `consistent` is false and the
 * warning names both.
 *
 * It also reports the two timestamps a healthy-looking run stream hides: when a
 * sync run last stored a new item, and the posted_at of the newest stored item.
 * Pure — the reads are done by the caller.
 */

export const REDDIT_SYNC_JOBS = ["syncRedditPosts", "syncRedditComments"] as const;

export interface SocialIngestionRouting {
  primary: string;
  /** Null when this process has the metered fallback switched off. */
  fallback: string | null;
  /** Always "api_process": the worker's environment is not visible from here. */
  scope: "api_process";
}

export interface SocialIngestionEvidence {
  job: string;
  status: string;
  finishedAt: string | null;
  /**
   * Providers the run says it used (`metadata.sources`) — empty when the run
   * made no upstream request (`requests === 0`): a run that asked nobody is no
   * evidence of any provider.
   */
  sources: string[];
  /** Upstream requests the run made (`metadata.attempts`). Null when not reported. */
  requests: number | null;
}

export interface SocialIngestionStatus {
  /**
   * The provider the worker recorded. Null when no run or snapshot names one;
   * when runs name several, the first in routing order.
   */
  provider: string | null;
  /** Every provider named by the newest sync runs, deduplicated. */
  observedProviders: string[];
  /** Provider and mock flag of the newest pulse snapshot. */
  snapshot: { provider: string | null; isMock: boolean | null; snapshotAt: string | null };
  isMock: boolean | null;
  evidence: SocialIngestionEvidence[];
  routing: SocialIngestionRouting;
  /** Evidence and routing name the same provider(s). Null with no evidence. */
  consistent: boolean | null;
  /** Newest run of each sync job that stored at least one new item. */
  lastSyncWithNewItemsAt: string | null;
  /** posted_at of the newest real stored item (active communities). */
  newestStoredItemAt: string | null;
  warning: string | null;
}

/** `metadata.attempts` — the requests the sync made. Null when not reported. */
function requestsOf(run: WorkerRunRow): number | null {
  const raw = run.metadata?.attempts;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/**
 * The providers a run USED. Workers before 2026-12-21 named the routed source
 * even when no request was made — the comment fallback with no thread to fetch
 * logged `sources: ["mindcase"], attempts: 0` every minute — so a run that
 * reports zero requests contributes no provider, whatever it names.
 */
function sourcesOf(run: WorkerRunRow): string[] {
  if (requestsOf(run) === 0) return [];
  const raw = run.metadata?.sources;
  return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
}

const newestOf = (times: (string | null | undefined)[]): string | null =>
  times.filter((t): t is string => Boolean(t)).sort().at(-1) ?? null;

export function describeSocialIngestion(input: {
  latestRuns: WorkerRunRow[];
  lastRunsWithNewItems: (WorkerRunRow | null)[];
  snapshot: { provider: string | null; isMock: boolean | null; snapshotAt: string | null };
  routing: SocialIngestionRouting;
  newestStoredItemAt: string | null;
  /** The sync jobs' existing stale windows (config/workerSchedule), by job. */
  staleAfterSecondsByJob: Map<string, number | null>;
  now: Date;
}): SocialIngestionStatus {
  const { routing, snapshot, now } = input;
  const syncRuns = input.latestRuns.filter((r) =>
    (REDDIT_SYNC_JOBS as readonly string[]).includes(r.jobName),
  );
  const evidence: SocialIngestionEvidence[] = syncRuns.map((r) => ({
    job: r.jobName,
    status: r.status,
    finishedAt: r.finishedAt,
    sources: sourcesOf(r),
    requests: requestsOf(r),
  }));

  const allowed = [routing.primary, ...(routing.fallback ? [routing.fallback] : [])];
  const observed = [...new Set(evidence.flatMap((e) => e.sources))].sort(
    (a, b) => rank(allowed, a) - rank(allowed, b) || a.localeCompare(b),
  );
  const provider = observed[0] ?? snapshot.provider ?? null;

  const named = [...observed, ...(snapshot.provider ? [snapshot.provider] : [])];
  const consistent =
    named.length === 0
      ? null
      : named.every((p) => allowed.includes(p)) &&
        (!snapshot.provider || observed.length === 0 || observed.includes(snapshot.provider));

  const lastSyncWithNewItemsAt = newestOf(input.lastRunsWithNewItems.map((r) => r?.finishedAt));

  let warning: string | null;
  if (consistent === false) {
    warning =
      `Provider evidence disagrees with this API process's routing: sync runs report ` +
      `[${observed.join(", ") || "none"}], the newest pulse snapshot reports ` +
      `${snapshot.provider ?? "none"}, this process routes to [${allowed.join(", ")}].`;
  } else {
    // A stream of healthy runs that store nothing looks exactly like a healthy
    // pipeline. Judged against the sync jobs' OWN stale windows — no new
    // threshold — and stated as fact: what is known is what was stored.
    const staleAfter = Math.max(
      0,
      ...REDDIT_SYNC_JOBS.map((j) => input.staleAfterSecondsByJob.get(j) ?? 0),
    );
    const lastNew = lastSyncWithNewItemsAt ? Date.parse(lastSyncWithNewItemsAt) : NaN;
    const stalled =
      staleAfter > 0 && (!Number.isFinite(lastNew) || now.getTime() - lastNew > staleAfter * 1000);
    // A run that made no request is not a healthy fetch — it fetched nothing.
    const healthyRecently = syncRuns.some(
      (r) =>
        (r.status === "success" || r.status === "success_without_change") && requestsOf(r) !== 0,
    );
    const failing = syncRuns.filter((r) => r.status === "error");
    const idle = syncRuns.filter(
      (r) => (r.status === "success" || r.status === "success_without_change") && requestsOf(r) === 0,
    );

    const parts: string[] = [];
    if (failing.length > 0) {
      parts.push(
        `Reddit sync is failing: ` +
          failing.map((r) => `${r.jobName} last run failed at ${r.finishedAt ?? "an unknown time"}`).join("; ") +
          ".",
      );
    }
    if (idle.length > 0 && stalled) {
      parts.push(
        `${idle.map((r) => r.jobName).join(", ")} reported success without making any upstream request.`,
      );
    }
    if (stalled && (healthyRecently || failing.length > 0 || idle.length > 0)) {
      parts.push(
        `${failing.length > 0 || idle.length > 0 ? "No Reddit sync" : "Reddit sync runs report success, but none"} ` +
          `has stored a new item since ${lastSyncWithNewItemsAt ?? "the start of the run history"}` +
          (input.newestStoredItemAt
            ? `; the newest stored item was posted ${input.newestStoredItemAt}.`
            : "."),
      );
    }
    warning = parts.length > 0 ? parts.join(" ") : null;
  }

  return {
    provider,
    observedProviders: observed,
    snapshot,
    isMock: snapshot.isMock ?? (provider ? provider === "mock" : null),
    evidence,
    routing,
    consistent,
    lastSyncWithNewItemsAt,
    newestStoredItemAt: input.newestStoredItemAt,
    warning,
  };
}

function rank(order: string[], value: string): number {
  const i = order.indexOf(value);
  return i === -1 ? order.length : i;
}
