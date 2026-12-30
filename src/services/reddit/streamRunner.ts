import { env } from "../../config/env.js";
import { boundsForArchive, boundsForPosts } from "./redditSyncPlan.js";
import {
  logSync,
  runSync,
  runSyncUntilCurrent,
  type SyncResult,
} from "./redditSync.service.js";
import {
  circuitPolicyFor,
  fetchForSource,
  gateFor,
  overlapSecondsFor,
  PRIMARY_SOURCE,
  type MeteredFetcher,
  type RouterDeps,
  type SourceDecision,
  type StreamPlan,
} from "./redditSourceRouter.js";
import { getRedditSourcesConfig } from "./sources/sourceConfig.js";
import type { RedditSourceId } from "./sources/catalog.js";

/**
 * EXECUTE ONE STREAM PLAN: the bounded probe (if any), then the serving
 * provider. Shared by the posts and comments jobs so the two cannot drift.
 *
 * Each run is a complete fetch → persist → checkpoint cycle on THAT provider's
 * own cursor row; the circuit transitions happen there. A failing run does not
 * reach for the next provider inside this tick — the next tick's plan reads
 * the recorded failure and decides (one decision per tick, from durable state).
 */

export type CoveragePage = { community: string; start: number; end: number; complete: boolean };

export type StreamRunOutcome = {
  results: SyncResult[];
  /** Providers actually contacted this tick, in order. */
  sources: RedditSourceId[];
  coverage: CoveragePage[];
  storedPosts: number;
  storedComments: number;
};

function decisionFor(source: RedditSourceId, role: "serve" | "probe"): SourceDecision {
  return {
    source,
    reason: role === "probe" ? "primary-probe" : source === PRIMARY_SOURCE ? "primary-healthy" : "primary-benched",
    isProbe: role === "probe",
  };
}

export async function runPlannedStream(params: {
  plan: StreamPlan;
  baseIntervalMs: number;
  marketOpen: boolean;
  logStream: "posts" | "comments";
  deps: { metered: MeteredFetcher; router?: RouterDeps };
}): Promise<StreamRunOutcome> {
  const { plan } = params;
  const config = getRedditSourcesConfig();
  const policy = circuitPolicyFor(config);
  const resource = plan.resource;
  const outcome: StreamRunOutcome = { results: [], sources: [], coverage: [], storedPosts: 0, storedComments: 0 };

  for (const run of plan.runs) {
    const decision = decisionFor(run.source, run.role);
    const probe = run.role === "probe";
    const common = {
      community: resource.community,
      contentType: resource.stream,
      threadId: resource.threadId,
      priority: 0,
      // Community streams are never retired: they are the only collectors.
      isProtected: true,
      baseIntervalMs: params.baseIntervalMs,
      source: run.source,
      overlapSeconds: overlapSecondsFor(run.source),
      circuit: policy,
      staleAfterMs: config.circuit.staleAfterMs,
      role: run.role,
    } as const;

    let pages: SyncResult[];
    if (run.source === PRIMARY_SOURCE) {
      // The free archive pages forward, one durable cycle per page.
      pages = await runSyncUntilCurrent({
        ...common,
        bounds: boundsForArchive(),
        maxPages: probe ? 1 : env.ARCTIC_SHIFT_MAX_PAGES_PER_SYNC,
        fetch: (maxResults, window) =>
          fetchForSource({ decision, resource, maxResults, window, deps: { ...params.deps.router, metered: params.deps.metered } }),
      });
    } else if (run.source === "mindcase") {
      // Metered per row, no time filter: one request, sized from the last yield.
      pages = [
        await runSync({
          ...common,
          bounds: boundsForPosts(),
          fetch: (maxResults, window) =>
            fetchForSource({ decision, resource, maxResults, window, deps: { ...params.deps.router, metered: params.deps.metered } }),
        }),
      ];
    } else {
      // A newest-first live provider walks back to the window start inside one
      // call, bounded by its page budget (one page for a probe).
      const gate = params.deps.router?.gate ?? gateFor(run.source, `${resource.stream.toLowerCase()}:${plan.operation}`, config);
      pages = [
        await runSync({
          ...common,
          bounds: boundsForArchive(),
          fetch: (maxResults, window) =>
            fetchForSource({
              decision,
              resource,
              maxResults,
              window,
              deps: {
                ...params.deps.router,
                metered: params.deps.metered,
                gate,
                maxPages: probe ? 1 : config.livePagesPerSync,
              },
            }),
        }),
      ];
    }

    outcome.sources.push(run.source);
    for (const result of pages) {
      logSync(params.logStream, params.marketOpen, result);
      outcome.results.push(result);
      outcome.storedPosts += result.storedPosts;
      outcome.storedComments += result.storedComments;
      if (result.coverage && !result.error) outcome.coverage.push({ community: resource.community, ...result.coverage });
    }
  }
  return outcome;
}
