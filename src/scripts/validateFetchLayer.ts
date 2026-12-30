/**
 * FETCHLAYER VALIDATION PROBE: run once, by hand, on the free trial credits.
 *
 *   npm run reddit:validate:fetchlayer                       # plan only, no network
 *   SERVICE_ROLE=worker FETCHLAYER_API_KEY=… \
 *     npm run reddit:validate:fetchlayer -- --execute [--max-credits 12]
 *
 * WHAT IT ANSWERS, with numbers instead of documentation summaries:
 *   - posts: page size, canonical ids, timestamps, cursor pagination, latency;
 *   - posts, historical: does /community-posts return anything for a window on
 *     2026-12-17 (the start of the Arctic Shift gap), or is the listing capped at
 *     the newest ~1,000 posts as documented;
 *   - comments, subreddit-wide: page size, post ids, PARENT ids, ordering,
 *     duplicates across pages, and how much time six pages span — which says
 *     whether walking the cursor back to 2026-12-17 is possible at all;
 *   - comments, one thread (/post): what a thread fetch returns and costs;
 *   - credits: the units each response reports (pagesScraped), summed.
 *
 * SAFETY:
 *   - Dry run by default: prints the plan and spends nothing.
 *   - --execute needs FETCHLAYER_API_KEY in the environment (never printed,
 *     never written anywhere) and a worker role, like every provider call.
 *   - An in-memory spend gate refuses any page past --max-credits (default 12,
 *     never more than the 30 trial credits). The plan's worst case is 10.
 *   - It never buys credits, never enables auto top-up and never writes to the
 *     database. A 402 (no credits) or 429 stops the run where it is.
 *   - Output is counts, ids formats, timestamps and latencies only: no post or
 *     comment text, no authors, no URLs.
 *
 * Afterwards: read the balance on the FetchLayer dashboard and, before enabling
 * the provider, set FETCHLAYER_PREPAID_CREDITS and FETCHLAYER_PREPAID_CREDITS_AS_OF
 * from it (see .env.example).
 */
import { requestJson } from "../providers/reddit/httpClient.js";
import { isMainModule } from "../lib/jobRunner.js";
import type { AdapterRequest, AdapterResult } from "../services/reddit/sources/adapter.js";
import { BudgetExceededError, type Reservation, type SpendGate } from "../services/reddit/sources/budget.js";
import { fetchLayerAdapter } from "../services/reddit/sources/liveAdapters.js";
import { getRedditSourcesConfig } from "../services/reddit/sources/sourceConfig.js";

/** The first day missing from the stored archive (Arctic Shift stalled on 2026-12-17). */
export const GAP_START = new Date("2026-12-17T00:00:00Z");
export const TRIAL_CREDITS = 30;
export const DEFAULT_MAX_CREDITS = 12;
const COMMUNITY = "wallstreetbets";

export type ProbeStep = {
  name: "posts-recent" | "posts-historical" | "comments-subreddit" | "comments-thread";
  description: string;
  /** Worst-case credits: one per billable page. */
  maxCredits: number;
};

export function probePlan(): ProbeStep[] {
  return [
    { name: "posts-recent", description: "adapter POSTS, last 6 h, ≤2 pages", maxCredits: 2 },
    {
      name: "posts-historical",
      description: "POST /community-posts sort=new createdAfter=2026-12-17T00:00Z createdBefore=2026-12-17T06:00Z, 1 page",
      maxCredits: 1,
    },
    { name: "comments-subreddit", description: "adapter COMMENTS (subreddit-wide) back towards 2026-12-17, ≤6 pages", maxCredits: 6 },
    { name: "comments-thread", description: "adapter COMMENTS for the newest post's thread (/post), 1 page", maxCredits: 1 },
  ];
}

export function readMaxCredits(argv: string[]): number {
  const i = argv.indexOf("--max-credits");
  const raw = i >= 0 ? Number(argv[i + 1]) : DEFAULT_MAX_CREDITS;
  if (!Number.isInteger(raw) || raw < 1) throw new Error("--max-credits must be a positive integer");
  if (raw > TRIAL_CREDITS) throw new Error(`--max-credits is capped at the ${TRIAL_CREDITS} trial credits`);
  return raw;
}

/** Page timings and units, recorded by the gate the adapter reserves through. */
export type GateLog = { reservedAt: number; settledAt: number | null; units: number }[];

/**
 * An in-memory gate with a hard cap. It records every page (reserve → settle
 * is that page's latency) and refuses the page that would pass the cap, so the
 * probe cannot spend more than it was given whatever the adapter does.
 */
export function cappedGate(cap: number, log: GateLog, clock: () => number = () => performance.now()): SpendGate & { used(): number } {
  let reserved = 0;
  let seq = 0;
  const open = new Map<string, number>();
  return {
    paid: true,
    chargedUsd: 0,
    used: () => reserved,
    async reserve(units: number): Promise<Reservation | null> {
      if (reserved + units > cap) {
        throw new BudgetExceededError("credits", `validation cap of ${cap} credits reached`);
      }
      reserved += units;
      const id = `probe-${(seq += 1)}`;
      open.set(id, log.push({ reservedAt: clock(), settledAt: null, units }) - 1);
      return { id, provider: "fetchlayer", period: "probe", estimatedUsd: 0, units, creditUnits: units };
    },
    async settle(reservation, actual) {
      const index = reservation ? open.get(reservation.id) : undefined;
      if (index !== undefined) {
        log[index]!.settledAt = clock();
        // Hold the cap to what the page reported, not what was reserved.
        reserved += actual.units - log[index]!.units;
        log[index]!.units = actual.units;
        open.delete(reservation!.id);
      }
      return 0;
    },
    async fail(reservation) {
      // Failed requests are not billed (FetchLayer pricing); keep the reservation
      // anyway — a probe errs towards counting.
      if (reservation) open.delete(reservation.id);
      return 0;
    },
    async release(reservation) {
      const index = reservation ? open.get(reservation.id) : undefined;
      if (index !== undefined) {
        reserved -= log[index]!.units;
        log[index]!.units = 0;
        open.delete(reservation!.id);
      }
    },
  };
}

const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.floor(s.length / 2)]!);
};

/** Everything measurable about one adapter call, with no content in it. */
export function summarize(result: AdapterResult, log: GateLog) {
  const ids = result.items.map((i) => i.redditId ?? i.id);
  const unique = new Set(ids);
  const comments = result.items.filter((i) => i.type === "comment");
  const latencies = log.flatMap((p) => (p.settledAt === null ? [] : [p.settledAt - p.reservedAt]));
  const spanHours =
    result.newestSeenAt && result.oldestSeenAt
      ? (result.newestSeenAt.getTime() - result.oldestSeenAt.getTime()) / 3_600_000
      : null;
  return {
    pages: result.pages,
    received: result.receivedCount,
    usable: result.items.length,
    recordsPerPage: result.pages > 0 ? Math.round((result.receivedCount / result.pages) * 10) / 10 : null,
    duplicateIds: ids.length - unique.size,
    canonicalIds: ids.every((id) => /^t[13]_[a-z0-9]+$/.test(id) || /^[a-z0-9]+$/.test(id)),
    commentsWithPostId: comments.filter((c) => !!c.postExternalId).length,
    commentsWithParentId: comments.filter((c) => !!c.parentCommentId).length,
    comments: comments.length,
    newest: result.newestSeenAt?.toISOString() ?? null,
    oldest: result.oldestSeenAt?.toISOString() ?? null,
    spanHours: spanHours === null ? null : Math.round(spanHours * 100) / 100,
    paginationValid: result.paginationValid,
    reachedWindowStart: result.reachedWindowStart,
    stopReason: result.stopReason ?? null,
    unitsReported: log.reduce((sum, p) => sum + p.units, 0),
    latencyMsMedian: median(latencies),
    latencyMsMax: latencies.length ? Math.round(Math.max(...latencies)) : null,
  };
}

/**
 * How many subreddit-wide comment pages reaching GAP_START would take, from the
 * span the probe's pages covered. An extrapolation, labelled as one.
 */
export function pagesToReach(start: Date, now: Date, pages: number, spanHours: number | null): number | null {
  if (!spanHours || spanHours <= 0 || pages <= 0) return null;
  const hours = (now.getTime() - start.getTime()) / 3_600_000;
  return Math.ceil((hours / spanHours) * pages);
}

function errorSummary(error: unknown) {
  const e = error as { name?: string; kind?: string; failureKind?: string; status?: number; message?: string };
  return {
    error: e.name ?? "Error",
    kind: e.kind ?? e.failureKind ?? null,
    status: e.status ?? null,
    // Provider error messages carry no secrets (the key is a header); trimmed.
    message: (e.message ?? String(error)).slice(0, 160),
  };
}

/**
 * Stop everything on an answer that says "no more": no credits (402), a key
 * problem (401/403), a rate or quota limit (429), or this probe's own cap.
 */
export function stopsTheProbe(error: unknown): boolean {
  if (error instanceof BudgetExceededError) return true;
  const e = error as { kind?: string; status?: number };
  return e.kind === "rate_limit" || e.kind === "not_configured" || [401, 402, 403, 429].includes(e.status ?? 0);
}

async function main(): Promise<void> {
  const execute = process.argv.includes("--execute");
  const cap = readMaxCredits(process.argv);
  const plan = probePlan();
  const worstCase = plan.reduce((sum, s) => sum + s.maxCredits, 0);
  console.log(JSON.stringify({ mode: execute ? "execute" : "plan", cap, worstCaseCredits: worstCase, plan }, null, 2));
  if (!execute) return;
  if (!process.env.FETCHLAYER_API_KEY?.trim()) {
    throw new Error("FETCHLAYER_API_KEY is not set: nothing was sent. Export it in this shell only; never commit it.");
  }

  const log: GateLog = [];
  const gate = cappedGate(cap, log);
  const now = new Date();
  const report: Record<string, unknown> = {};
  let stop = false;
  const run = async (name: ProbeStep["name"], request: Omit<AdapterRequest, "gate" | "community" | "maxResults">) => {
    if (stop) return null;
    const pageLog: GateLog = [];
    const before = log.length;
    try {
      const result = await fetchLayerAdapter.fetch({ ...request, community: COMMUNITY, maxResults: 25, gate });
      pageLog.push(...log.slice(before));
      report[name] = summarize(result, pageLog);
      return result;
    } catch (error) {
      report[name] = errorSummary(error);
      if (stopsTheProbe(error)) stop = true;
      return null;
    }
  };

  const posts = await run("posts-recent", {
    stream: "POSTS", threadId: "", maxPages: 2,
    window: { after: new Date(now.getTime() - 6 * 3_600_000), before: now },
  });

  // Historical posts: the adapter never sends createdBefore (it walks from the
  // newest), so this window is asked for directly, with the documented body.
  if (!stop) {
    const t0 = performance.now();
    try {
      await gate.reserve(1);
      const base = getRedditSourcesConfig().providers.fetchlayer.baseUrl.replace(/\/+$/, "");
      const body = await requestJson<Record<string, unknown>>({
        provider: "fetchlayer",
        url: `${base}/community-posts`,
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.FETCHLAYER_API_KEY!.trim()}` },
        body: {
          subreddit: COMMUNITY, sort: "new", pages: 1,
          createdAfter: "2026-12-17T00:00:00Z", createdBefore: "2026-12-17T06:00:00Z",
        },
        timeoutMs: 45_000, maxRetries: 0, retryDelayMs: 0, label: "community-posts(historical)", idempotent: true,
      });
      const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
      const created = items.map((i) => Date.parse(String(i.createdAt))).filter(Number.isFinite);
      report["posts-historical"] = {
        records: items.length,
        insideWindow: created.filter((t) => t >= Date.parse("2026-12-17T00:00:00Z") && t < Date.parse("2026-12-17T06:00:00Z")).length,
        oldest: created.length ? new Date(Math.min(...created)).toISOString() : null,
        newest: created.length ? new Date(Math.max(...created)).toISOString() : null,
        pagesScraped: typeof body.pagesScraped === "number" ? body.pagesScraped : null,
        partial: body.partial === true,
        nextCursor: typeof body.nextCursor === "string",
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (error) {
      report["posts-historical"] = errorSummary(error);
      if (stopsTheProbe(error)) stop = true;
    }
  }

  const comments = await run("comments-subreddit", {
    stream: "COMMENTS", threadId: "", maxPages: 6, window: { after: GAP_START, before: now },
  });
  const summary = report["comments-subreddit"] as ReturnType<typeof summarize> | undefined;
  if (comments && summary?.spanHours) {
    report["comments-subreddit-extrapolation"] = {
      note: "Extrapolated from the span six pages covered; not a measured limit.",
      pagesToReachGapStart: pagesToReach(GAP_START, now, summary.pages, summary.spanHours),
    };
  }

  const newestPost = posts?.items.find((i) => i.type === "post");
  const threadId = newestPost ? (newestPost.redditId ?? newestPost.id).replace(/^t3_/, "") : null;
  if (threadId) {
    await run("comments-thread", {
      stream: "COMMENTS", threadId, maxPages: 1, window: { after: null, before: now },
    });
  } else {
    report["comments-thread"] = { skipped: "no post id from posts-recent" };
  }

  console.log(JSON.stringify({ creditsUsedPerGate: gate.used(), stoppedEarly: stop, report }, null, 2));
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error(JSON.stringify(errorSummary(error)));
    process.exitCode = 1;
  });
}
