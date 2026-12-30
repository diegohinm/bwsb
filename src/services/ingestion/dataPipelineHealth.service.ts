import { Prisma } from "@prisma/client";

import { ACTIVE_REDDIT_COMMUNITIES } from "../../config/redditCommunities.js";
import { prisma } from "../../lib/prisma.js";
import { responseCache } from "../../lib/responseCache.js";
import { sanitizeText } from "../../providers/reddit/providerErrors.js";
import { getUsMarketSessionStatus } from "../market/usMarketCalendar.js";
import { budgetPeriod, createPrismaSpendLedger } from "../reddit/sources/budget.js";
import { isOperationEligible, operationFor, REDDIT_SOURCE_CATALOG, type RedditSourceId } from "../reddit/sources/catalog.js";
import { effectiveState } from "../reddit/sources/circuitBreaker.js";
import { configurationBlocker, getRedditSourcesConfig } from "../reddit/sources/sourceConfig.js";

/**
 * DATA PIPELINE HEALTH — one operator view of every data stream, with each
 * timestamp named for what it is. Publication time (when Reddit says a post
 * was made, when a bar opened) and ingestion time (when WE stored it) are
 * reported separately and never substituted for one another.
 *
 *   HEALTHY       serving from the preferred source, data current
 *   DEGRADED      serving, but from a failover source or behind its cadence
 *   FAILED        the source(s) that should serve are failing (circuit open)
 *   BLOCKED       nothing may serve by configuration / budget / approval
 *   VALID_EMPTY   working, and "no new data" is the correct answer (closed market)
 *   UNVERIFIED    never observed: no run, no cursor, no stored data to judge
 *
 * Reads PostgreSQL only. Contains no secrets: error texts are sanitized and
 * API keys are reported as present/absent, never shown.
 */

export type PipelineStatus = "HEALTHY" | "DEGRADED" | "FAILED" | "BLOCKED" | "VALID_EMPTY" | "UNVERIFIED";

type ProviderRow = {
  provider: string;
  circuitState: string | null;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  cooldownUntil: Date | null;
  lastSuccessfulSyncAt: Date | null;
  lastAttemptAt: Date | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastCreatedAt: Date | null;
};

export type ProviderHealth = {
  provider: RedditSourceId;
  /** Why it may not serve at all (configuration / capability / contract). */
  blocker: string | null;
  circuit: string;
  consecutiveFailures: number;
  cooldownUntil: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  /** Newest PUBLICATION time this provider's checkpoint has reached. */
  checkpointPublishedAt: string | null;
  lastErrorCode: string | null;
  lastError: string | null;
};

export type StreamHealth = {
  community: string;
  stream: "POSTS" | "COMMENTS";
  status: PipelineStatus;
  reason: string;
  servingProvider: RedditSourceId | null;
  newestPublishedAt: string | null;
  newestIngestedAt: string | null;
  verifiedCoverageThrough: string | null;
  knownGaps: number;
  providers: ProviderHealth[];
};

/** Pure: a stream's status from its providers. Exported for tests. */
export function classifyStream(params: {
  providers: ProviderHealth[];
  chain: RedditSourceId[];
  intervalMs: number;
  now: Date;
}): { status: PipelineStatus; reason: string; serving: RedditSourceId | null } {
  const eligible = params.providers.filter((p) => !p.blocker);
  if (eligible.length === 0) return { status: "BLOCKED", reason: "no provider is permitted to serve", serving: null };
  const serving = eligible.find((p) => p.circuit === "CLOSED") ?? null;
  if (!serving) {
    const everRan = eligible.some((p) => p.lastAttemptAt);
    return everRan
      ? { status: "FAILED", reason: "every permitted provider's circuit is open", serving: null }
      : { status: "UNVERIFIED", reason: "no attempt recorded yet", serving: null };
  }
  if (!serving.lastSuccessAt) return { status: "UNVERIFIED", reason: `${serving.provider} has never succeeded`, serving: serving.provider };
  const age = params.now.getTime() - Date.parse(serving.lastSuccessAt);
  if (age > Math.max(3 * params.intervalMs, 15 * 60_000)) {
    return { status: "DEGRADED", reason: `last success ${Math.round(age / 60_000)} min ago`, serving: serving.provider };
  }
  if (serving.provider !== eligible[0]!.provider) {
    return { status: "DEGRADED", reason: `serving from failover ${serving.provider}`, serving: serving.provider };
  }
  return { status: "HEALTHY", reason: `serving from ${serving.provider}`, serving: serving.provider };
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

async function streamHealth(community: string, stream: "POSTS" | "COMMENTS", now: Date): Promise<StreamHealth> {
  const config = getRedditSourcesConfig();
  const chain = config.priority;
  const rows = await prisma.redditIngestionCursor.findMany({
    where: { subreddit: community, contentType: stream, threadId: "", provider: { in: chain } },
    select: {
      provider: true, circuitState: true, consecutiveFailures: true, consecutiveSuccesses: true,
      cooldownUntil: true, lastSuccessfulSyncAt: true, lastAttemptAt: true, lastErrorCode: true,
      lastErrorMessage: true, lastCreatedAt: true,
    },
  });
  const byProvider = new Map<string, ProviderRow>(rows.map((r) => [r.provider, r]));
  const operation = operationFor(stream, false);
  const providers: ProviderHealth[] = chain.map((id) => {
    const row = byProvider.get(id);
    const blocker =
      configurationBlocker(config, id) ??
      (isOperationEligible(id, operation)
        ? null
        : REDDIT_SOURCE_CATALOG[id].contracts[operation] === "unverified"
          ? "contract-unverified"
          : "capability-missing");
    const circuit = row
      ? effectiveState({
          circuitState: row.circuitState,
          consecutiveFailures: row.consecutiveFailures,
          consecutiveSuccesses: row.consecutiveSuccesses,
          cooldownUntil: row.cooldownUntil,
        }, now)
      : "CLOSED";
    return {
      provider: id,
      blocker,
      circuit,
      consecutiveFailures: row?.consecutiveFailures ?? 0,
      cooldownUntil: iso(row?.cooldownUntil),
      lastAttemptAt: iso(row?.lastAttemptAt),
      lastSuccessAt: iso(row?.lastSuccessfulSyncAt),
      checkpointPublishedAt: iso(row?.lastCreatedAt),
      lastErrorCode: row?.lastErrorCode ?? null,
      lastError: row?.lastErrorMessage ? sanitizeText(row.lastErrorMessage).slice(0, 300) : null,
    };
  });

  const table = stream === "POSTS" ? Prisma.raw("social_posts") : Prisma.raw("social_comments");
  const [newest] = await prisma.$queryRaw<{ published: Date | null; ingested: Date | null }[]>(Prisma.sql`
    SELECT max(posted_at) FILTER (WHERE posted_at <= now()) AS published, max(fetched_at) AS ingested
      FROM ${table} WHERE subreddit = ${community} AND provider IS NOT NULL AND provider <> 'mock'`);
  const coverage = await prisma.redditCoverageInterval
    .findFirst({ where: { subreddit: community, contentType: stream, status: "complete" }, orderBy: { endAt: "desc" }, select: { endAt: true } })
    .catch(() => null);
  const gaps = await prisma.redditCoverageInterval
    .count({ where: { subreddit: community, contentType: stream, status: "missing" } })
    .catch(() => 0);

  const intervalMs = stream === "POSTS" ? 10 * 60_000 : 60_000;
  const verdict = classifyStream({ providers, chain, intervalMs, now });
  return {
    community,
    stream,
    status: verdict.status,
    reason: verdict.reason,
    servingProvider: verdict.serving,
    newestPublishedAt: iso(newest?.published),
    newestIngestedAt: iso(newest?.ingested),
    verifiedCoverageThrough: iso(coverage?.endAt),
    knownGaps: gaps,
    providers,
  };
}

async function marketHealth(now: Date) {
  const session = getUsMarketSessionStatus(now);
  const [quotes] = await prisma.$queryRaw<{ n: number; observed: Date | null; updated: Date | null }[]>(Prisma.sql`
    SELECT count(*)::int AS n, max(observed_at) AS observed, max(updated_at) AS updated
      FROM market_quotes_latest WHERE is_mock = false`);
  const lastRun = await prisma.workerRuns.findFirst({
    where: { jobName: "refreshMarketQuotes" },
    orderBy: { createdAt: "desc" },
    select: { status: true, createdAt: true, errorMessage: true },
  }).catch(() => null);
  const moversAt = await prisma.$queryRaw<{ at: Date | null }[]>(Prisma.sql`SELECT max(snapshot_at) AS at FROM market_movers_snapshots`)
    .then((r) => r[0]?.at ?? null)
    .catch(() => null);
  const events = await prisma.$queryRaw<{ status: string; n: number }[]>(Prisma.sql`
    SELECT status, count(*)::int AS n FROM market_provider_events
     WHERE provider = 'databento' AND created_at > now() - interval '24 hours' GROUP BY status`).catch(() => []);

  const observed = quotes?.observed ?? null;
  let status: PipelineStatus;
  let reason: string;
  if (!observed) {
    status = "UNVERIFIED";
    reason = "no stored real quote";
  } else if (lastRun?.status === "error") {
    status = "FAILED";
    reason = "last quote refresh failed";
  } else if (!session.isRegularSessionOpen) {
    status = "VALID_EMPTY";
    reason = "market closed: serving the last stored session";
  } else {
    const lagMin = (now.getTime() - observed.getTime()) / 60_000;
    status = lagMin <= 15 + 15 ? "HEALTHY" : "DEGRADED";
    reason = `newest bar ${Math.round(lagMin)} min old (15 min delayed feed)`;
  }
  return {
    status,
    reason,
    session: {
      isRegularSessionOpen: session.isRegularSessionOpen,
      isEarlyClose: session.isEarlyClose,
      holiday: session.holiday,
      sessionClose: session.sessionClose,
    },
    quotes: { symbols: Number(quotes?.n ?? 0), newestBarAt: iso(observed), newestStoredAt: iso(quotes?.updated) },
    movers: { newestSnapshotAt: iso(moversAt), scope: "tracked_universe" },
    lastRefresh: lastRun
      ? { status: lastRun.status, at: lastRun.createdAt.toISOString(), error: lastRun.errorMessage ? sanitizeText(lastRun.errorMessage).slice(0, 200) : null }
      : null,
    databentoRequests24h: Object.fromEntries(events.map((e) => [e.status, Number(e.n)])),
  };
}

export async function readDataPipelineHealth(now = new Date()) {
  const config = getRedditSourcesConfig();
  const streams: StreamHealth[] = [];
  for (const community of ACTIVE_REDDIT_COMMUNITIES) {
    for (const stream of ["POSTS", "COMMENTS"] as const) streams.push(await streamHealth(community, stream, now));
  }
  const ledger = createPrismaSpendLedger(config);
  const budget = await ledger.summary(budgetPeriod(now)).catch(() => null);
  // Credit balances of the credit-funded providers that are switched on.
  const credits: Record<string, unknown> = {};
  for (const p of Object.values(config.providers)) {
    if (!p.creditFunded || !p.enabled) continue;
    const balance = await ledger.credits(p.id, now).catch(() => null);
    credits[p.id] = balance
      ? { declared: balance.declared, asOf: balance.asOf, consumed: balance.consumed, reserved: balance.reserved, remaining: balance.remaining, includedLeft: balance.includedLeft }
      : { unavailable: true };
  }
  const retention = await prisma.workerRuns.findFirst({
    where: { jobName: "dataRetention" },
    orderBy: { createdAt: "desc" },
    select: { status: true, createdAt: true, metadata: true },
  }).catch(() => null);
  const market = await marketHealth(now);

  const order: PipelineStatus[] = ["FAILED", "BLOCKED", "DEGRADED", "UNVERIFIED", "VALID_EMPTY", "HEALTHY"];
  const worst = [...streams.map((s) => s.status), market.status].sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] ?? "UNVERIFIED";

  return {
    status: worst,
    generatedAt: now.toISOString(),
    reddit: {
      priority: config.priority,
      autoFailover: config.autoFailover,
      autoFailback: config.autoFailback,
      paidProvidersEnabled: config.paidProvidersEnabled,
      mindcaseAuthorized: config.mindcaseAuthorized,
      credentials: Object.fromEntries(
        Object.values(config.providers).map((p) => [p.id, p.credentialsPresent ? "present" : "absent"]),
      ),
      streams,
      budget: budget
        ? { period: budget.period, targetUsd: budget.targetUsd, maxUsd: budget.maxUsd, committedUsd: budget.committedUsd, level: budget.level, basis: budget.basisNote }
        : { unavailable: true },
      credits,
    },
    market,
    shared: {
      retention: retention
        ? { status: retention.status, at: retention.createdAt.toISOString(), report: retention.metadata }
        : null,
      responseCache: responseCache.snapshot(),
    },
  };
}
