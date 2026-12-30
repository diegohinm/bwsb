import { env } from "../config/env.js";
import { ACTIVE_REDDIT_COMMUNITIES } from "../config/redditCommunities.js";
import {
  activeCommunities,
  canRunRedditIngestion,
  runtimeConfigStatus,
} from "../services/reddit/redditRuntimeConfig.js";
import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
import { getUsMarketSessionStatus } from "../services/market/usMarketCalendar.js";
import { formatUsd } from "../services/reddit/mindcaseBudget.service.js";
import { checkSyncAttempts, postsIntervalMs } from "../services/reddit/redditSync.service.js";
import {
  benchPrimaryIfLagging,
  describePlan,
  describeRedditRouting,
  planStream,
  PRIMARY_SOURCE,
} from "../services/reddit/redditSourceRouter.js";
import { runPlannedStream } from "../services/reddit/streamRunner.js";
import { meteredRedditFetcher } from "../services/reddit/meteredRedditFetcher.js";

/**
 * WORKER JOB — post discovery for the ingested communities.
 *
 * POSTS ARE A DISCOVERY STREAM, not a latency-sensitive one. Their job is to
 * find threads: the Daily Discussion, the Tomorrow and Weekend megathreads, and
 * ordinary posts worth reading comments from. Nobody is watching for a post to
 * appear within seconds, so ten minutes is ample and one minute would be four
 * hundred wasted requests a day.
 *
 * THE SOURCE IS NOT CHOSEN HERE. This job asks the router which upstream owns
 * the stream this cycle and uses whatever it is handed. That indirection is the
 * point: when the job resolved its own provider from the social factory, the
 * free archive could be configured as primary while every scheduled run still
 * went to the metered client, and both settings looked correct in isolation.
 *
 * ONE COMMUNITY, TODAY. `redditConfig.ingestionCommunities` defaults to
 * wallstreetbets alone. The previous sweep iterated `redditConfig.subreddits` —
 * five communities — at 50 rows each, every ten minutes: 250 billable rows per
 * cycle for content of which only wallstreetbets was ever displayed. The
 * multi-community support is untouched; what changed is that being TRACKED no
 * longer means being PAID FOR.
 */

export async function syncRedditPosts(): Promise<JobMetadata> {
  const market = getUsMarketSessionStatus();

  // SCOPE COMES FROM THE BACKEND, and if it cannot be verified nothing runs.
  // `activeCommunities()` returns an empty array when unauthorised, so there is
  // no value it could return that would widen what we fetch.
  if (!canRunRedditIngestion()) {
    const status = runtimeConfigStatus();
    console.warn(
      "[reddit-ingestion] SKIPPED — runtime config unavailable; no Mindcase requests made.",
    );
    return { status: "skipped", reason: "runtime config unavailable", ...status };
  }

  const communities = activeCommunities();
  if (communities.length === 0) {
    return { status: "skipped", reason: "no active communities" };
  }

  let rowsReceived = 0;
  let newItems = 0;
  let duplicates = 0;
  let estimatedCostUsd = 0;
  let attempts = 0;
  const failed: string[] = [];
  const paused: string[] = [];
  const pauses: string[] = [];
  const sources: string[] = [];
  const plans: string[] = [];
  const coverage = [];

  for (const community of communities) {
    const resource = { community, stream: "POSTS" as const, threadId: "" };

    // WHO SERVES THIS CYCLE — one plan, read from durable state (each
    // provider's circuit row, the catalog, the configuration and the paid
    // budget) before any request is built.
    const plan = await planStream(resource);
    plans.push(describePlan(plan));
    if (plan.paused) {
      console.warn(
        `[reddit/posts sync] PAUSED community=${community} reason=${plan.decision.reason} ` +
          `skipped=${plan.decision.skipped.map((s) => `${s.id}:${s.reason}`).join(",")}. ` +
          `No upstream request made; the API keeps serving stored data.`,
      );
      paused.push(community);
      pauses.push(`${community}: ${plan.decision.reason}, next probe after ${plan.retryAt ?? "cooldown"}`);
      continue;
    }

    const ran = await runPlannedStream({
      plan,
      // A community's post stream is never retired. It is the only thing that
      // discovers new threads, so letting it go quiet would end ingestion.
      baseIntervalMs: postsIntervalMs(),
      marketOpen: market.isRegularSessionOpen,
      logStream: "posts",
      deps: { metered: meteredRedditFetcher },
    });
    sources.push(...ran.sources);
    coverage.push(...ran.coverage);

    attempts += ran.results.length;
    for (const result of ran.results) {
      rowsReceived += result.rowsReceived;
      newItems += result.newItems;
      duplicates += result.duplicates;
      estimatedCostUsd += result.estimatedCostUsd;
      if (result.error) failed.push(`${community}:${result.source}`);
    }

    const lastPrimary = [...ran.results].reverse().find((r) => r.source === PRIMARY_SOURCE);
    if (lastPrimary && !lastPrimary.error) {
      // Lag is judged only on a cycle that actually succeeded: a failed fetch
      // reports no lag, and a failure is already counted as a failure.
      await benchPrimaryIfLagging({ resource, lagSeconds: lastPrimary.lagSeconds });
    }
  }

  // Nothing new is the NORMAL outcome of a ten-minute poll on a quiet hour, not
  // a failure — and it is the cheap outcome, which is the point.
  const quiet = newItems === 0;
  return {
    ...checkSyncAttempts("POSTS", attempts, failed.length, pauses),
    ...(quiet ? { status: "success_without_change" as const } : {}),
    communities,
    sources,
    plans,
    coverage,
    ...(paused.length > 0 ? { paused } : {}),
    marketOpen: market.isRegularSessionOpen,
    rowsReceived,
    newItems,
    duplicates,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
    efficiencyPercent: rowsReceived > 0 ? Math.round((newItems / rowsReceived) * 100) : 0,
    failed,
  };
}

/**
 * One-line startup declaration of what this worker will actually spend.
 *
 * Printed once, at boot, because the single most useful thing to see in a log
 * after a cost incident is what the process BELIEVED its configuration was.
 */
export function describeRedditIngestion(): string {
  return [
    "[reddit-ingestion]",
    describeRedditRouting(),
    `communities=${ACTIVE_REDDIT_COMMUNITIES.join(",") || "none"}`,
    `postsInterval=${env.REDDIT_POSTS_INTERVAL_MINUTES}m`,
    `commentsMarketOpenInterval=${env.REDDIT_COMMENTS_MARKET_OPEN_INTERVAL_MINUTES}m`,
    `commentsMarketClosedInterval=${env.REDDIT_COMMENTS_MARKET_CLOSED_INTERVAL_MINUTES}m`,
    "marketTimezone=America/New_York",
    `costPerRowUsd=${env.MINDCASE_COST_PER_RESULT_USD}`,
    `postsLimit=${env.REDDIT_POSTS_FETCH_LIMIT}`,
    `commentsLimit=${env.REDDIT_COMMENTS_FETCH_LIMIT}`,
    `threadsPerSync=${env.REDDIT_COMMENT_THREADS_PER_SYNC}`,
    `dailyBudget=${formatUsd(env.MINDCASE_MAX_ESTIMATED_COST_PER_DAY_USD)}`,
  ].join(" ");
}

if (isMainModule(import.meta.url)) {
  await runJobAsScript("syncRedditPosts", syncRedditPosts);
}
