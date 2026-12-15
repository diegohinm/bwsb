import { Router, type Request, type RequestHandler, type Response } from "express";

import { BRANDING } from "../config/branding.js";
import { env } from "../config/env.js";
import { snapshot } from "../lib/metrics.js";
import { prisma } from "../lib/prisma.js";

export const healthRouter = Router();

/**
 * GET /health — the platform's liveness probe.
 *
 * Deliberately touches NOTHING: no database round-trip, no provider, no cache.
 * A health check that queries Postgres turns a slow database into a restart
 * loop, and one that reaches Arctic Shift makes an upstream outage look like a
 * dead service. This answers "is the process serving HTTP", which is the only
 * question the probe is asking.
 *
 * `ok` is kept alongside `status` so existing callers do not break.
 */
healthRouter.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    ok: true,
    service: BRANDING.serviceName,
    product: BRANDING.productName,
    internalProjectName: BRANDING.internalProjectName,
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /health/metrics — this process's counters.
 *
 * THE POINT OF THIS ENDPOINT is making one claim checkable: that a normal
 * Discussion session costs no provider requests. On the API process
 * `databento_requests` is supposed to read 0 no matter how much Reddit traffic
 * has been served, and `market_cache_hits` is supposed to grow while it stays
 * there. The worker reports its own set separately, where the Databento count
 * is SUPPOSED to move — that is the only process allowed to make it move.
 *
 * In-process and reset by every restart, which is why `uptimeSeconds` is part of
 * the payload: a counter without a window is not a measurement. It is not a
 * metrics backend and is not meant to become one — see lib/metrics.ts.
 *
 * Separate from /health on purpose: the liveness probe must keep touching
 * nothing, and must not start failing because a counter serializer threw.
 */
healthRouter.get("/health/metrics", (_req: Request, res: Response) => {
  res.json({
    service: BRANDING.serviceName,
    role: env.SERVICE_ROLE,
    ...snapshot(),
    timestamp: new Date().toISOString(),
  });
});

export interface DatabaseCheck {
  status: "ok" | "error";
  latencyMs: number;
  checkedAt: string;
}

export interface ReadinessOptions {
  /** Resolves when the database answers; rejects (or hangs) when it does not. */
  checkDatabase?: () => Promise<unknown>;
  /** Upper bound for one check; slower counts as a failure. */
  timeoutMs?: number;
  /** How long one result is reused, so bursts of probes cost one query. */
  cacheMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
}

/**
 * GET /health/ready — can this process reach its database?
 *
 * The third of three separate questions, kept apart on purpose:
 *   process alive    the container/platform sees the process running
 *   HTTP available   GET /health — touches nothing, safe as a liveness probe
 *   database ready   THIS — one `SELECT 1` through the shared Prisma pool
 *
 * NEVER use it as a liveness or restart probe: a slow database would turn into
 * a restart loop, which is exactly what /health exists to avoid. It is for a
 * human, a deploy smoke test or a load balancer deciding where to route.
 *
 * Public, so it is made cheap to call: one result is reused for `cacheMs`, and
 * concurrent callers share the check already in flight — a burst of requests
 * costs one query, never one per request. The response says only "ok"/"error";
 * the driver's message (which names the database host) goes to the log only.
 */
export function createReadinessHandler(options: ReadinessOptions = {}): RequestHandler {
  const checkDatabase = options.checkDatabase ?? (() => prisma.$queryRaw`SELECT 1`);
  const timeoutMs = options.timeoutMs ?? 3_000;
  const cacheMs = options.cacheMs ?? 5_000;
  const now = options.now ?? Date.now;

  let last: { at: number; result: DatabaseCheck } | undefined;
  let inFlight: Promise<DatabaseCheck> | undefined;

  async function runCheck(): Promise<DatabaseCheck> {
    const started = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    });
    let status: DatabaseCheck["status"] = "ok";
    try {
      await Promise.race([checkDatabase(), timeout]);
    } catch (err) {
      status = "error";
      console.error(
        "[health] database readiness check failed:",
        err instanceof Error ? err.message : err,
      );
    } finally {
      clearTimeout(timer);
    }
    return { status, latencyMs: now() - started, checkedAt: new Date().toISOString() };
  }

  return async (_req: Request, res: Response) => {
    if (!last || now() - last.at >= cacheMs) {
      inFlight ??= runCheck().finally(() => {
        inFlight = undefined;
      });
      const result = await inFlight;
      last = { at: now(), result };
    }
    const database = last.result;
    const ready = database.status === "ok";
    res.set("Cache-Control", "no-store");
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "unavailable",
      ok: ready,
      service: BRANDING.serviceName,
      checks: { database },
      timestamp: new Date().toISOString(),
    });
  };
}

healthRouter.get("/health/ready", createReadinessHandler());
