import { Router, type Request, type RequestHandler, type Response } from "express";

import { BRANDING } from "../config/branding.js";
import { env } from "../config/env.js";
import { snapshot } from "../lib/metrics.js";
import { pendingBootConnect, prisma } from "../lib/prisma.js";
import { requireInternalOrAdmin } from "../middleware/requireInternalOrAdmin.js";
import { schemaGateState, type SchemaGateState } from "../lib/schemaGate.js";

/**
 * The public probes, /health, /health/live and /health/ready, as their own router.
 *
 * server.ts mounts it BEFORE the session store and optionalAuth: a probe that
 * carries a `yt_session` cookie (a browser hitting /health) would otherwise pay
 * a session lookup in Postgres before the answer, and a slow or saturated
 * database would make LIVENESS slow or fail. Neither probe reads `req.user`.
 */
export function createHealthProbeRouter(readiness: ReadinessOptions = {}): Router {
  const router = Router();
  const schema = readiness.schemaState ?? schemaGateState;
  router.get("/health", deployGate(schema));
  router.get("/health/live", liveness);
  router.get("/health/ready", createReadinessHandler(readiness));
  return router;
}

/** Whether a gate state lets a probe answer healthy: off (no gate in this process) or verified. */
function schemaPermits(state: SchemaGateState): boolean {
  return state.status === "off" || state.status === "compatible";
}

/**
 * GET /health — the platform's health check (render.yaml healthCheckPath).
 *
 * Liveness PLUS the boot-time schema verdict, read from memory: still no
 * database round-trip per probe, so a slow database cannot make it slow or
 * fail once the schema has been verified. Until then (verifying, unreachable)
 * and whenever the database lacks migrations this build needs (incompatible),
 * it answers 503, so a deploy that is ahead of its database never passes the
 * platform's health check and never receives traffic: the previous instance
 * keeps serving. The response names only the state; what is missing goes to
 * the log and to the operator-only pipeline health endpoint.
 */
function deployGate(schema: () => SchemaGateState) {
  return (_req: Request, res: Response): void => {
    const state = schema();
    if (schemaPermits(state)) {
      liveness(_req, res);
      return;
    }
    res.set("Cache-Control", "no-store");
    res.status(503).json({
      status: state.status === "incompatible" ? "schema_incompatible" : "starting",
      ok: false,
      service: BRANDING.serviceName,
      schema: state.status,
      timestamp: new Date().toISOString(),
    });
  };
}

/** The probes with the real database check; mounted first in server.ts. */
export const healthProbeRouter = createHealthProbeRouter();

/**
 * Every health route: the probes plus /health/metrics. server.ts mounts this
 * after optionalAuth for /health/metrics; the probes in it are the same router
 * (one readiness cache), already answered by the earlier healthProbeRouter.
 */
export const healthRouter = Router();
healthRouter.use(healthProbeRouter);

/**
 * GET /health/live (and /health once the schema is verified) — liveness.
 *
 * Deliberately touches NOTHING: no database round-trip, no provider, no cache.
 * A health check that queries Postgres turns a slow database into a restart
 * loop, and one that reaches Arctic Shift makes an upstream outage look like a
 * dead service. This answers "is the process serving HTTP", which is the only
 * question the probe is asking.
 *
 * `ok` is kept alongside `status` so existing callers do not break.
 */
function liveness(_req: Request, res: Response): void {
  res.json({
    status: "ok",
    ok: true,
    service: BRANDING.serviceName,
    product: BRANDING.productName,
    internalProjectName: BRANDING.internalProjectName,
    timestamp: new Date().toISOString(),
  });
}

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
 *
 * OPERATOR-ONLY in production (requireInternalOrAdmin: `x-admin-secret` or an
 * ADMIN_EMAILS session; 403 otherwise, and closed when neither is configured).
 * Open in development and tests. /health and /health/ready stay public — the
 * platform probes them unauthenticated.
 *
 * Unlike the probes it runs AFTER optionalAuth (the ADMIN_EMAILS path reads
 * `req.user`), which is why it is not part of healthProbeRouter.
 */
healthRouter.get("/health/metrics", requireInternalOrAdmin, (_req: Request, res: Response) => {
  res.json({
    service: BRANDING.serviceName,
    role: env.SERVICE_ROLE,
    ...snapshot(),
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /health/schema — OPERATOR ONLY: the schema gate's full verdict (which
 * migrations, tables, columns and indexes are missing). Outside /api so it
 * still answers while the gate blocks application routes, and after
 * optionalAuth like /health/metrics. Names of database objects only, no URL.
 */
healthRouter.get("/health/schema", requireInternalOrAdmin, (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  res.json({ service: BRANDING.serviceName, role: env.SERVICE_ROLE, ...schemaGateState() });
});

export interface DatabaseCheck {
  status: "ok" | "error";
  latencyMs: number;
  checkedAt: string;
}

/** The slice of the Prisma client the readiness query needs (a fake in tests). */
export interface ReadinessDatabase {
  $transaction<T>(
    fn: (tx: { $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown> }) => Promise<T>,
    options: { maxWait: number; timeout: number },
  ): Promise<T>;
}

/**
 * The default readiness query, bounded on the DATABASE side as well as here.
 *
 * Racing a plain `SELECT 1` against a timer only stops the HTTP response from
 * waiting: the query keeps running and keeps its pool connection. So the query
 * cancels itself instead:
 *   - `SET LOCAL statement_timeout` (via set_config, which takes a bind
 *     parameter) — Postgres aborts the SELECT at `timeoutMs` and the connection
 *     goes back to the pool healthy. LOCAL: it dies with the transaction, so the
 *     pooled connection never keeps it;
 *   - `maxWait` — gives up waiting for a pool slot at `timeoutMs` instead of the
 *     API's 10s pool_timeout, so a busy pool is not queued on further;
 *   - `timeout` — Prisma rolls the transaction back at `timeoutMs`.
 * A dead socket is the one case none of these reach; Prisma's socket_timeout
 * (config/databasePool.ts) ends it, and the handler below never starts another
 * query until this one has settled.
 */
export function createDatabaseCheck(db: ReadinessDatabase, timeoutMs: number): () => Promise<unknown> {
  return () =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`;
        await tx.$queryRaw`SELECT 1`;
      },
      { maxWait: timeoutMs, timeout: timeoutMs },
    );
}

export interface ReadinessOptions {
  /** Resolves when the database answers; rejects (or hangs) when it does not. */
  checkDatabase?: () => Promise<unknown>;
  /** Upper bound for one check; slower counts as a failure. */
  timeoutMs?: number;
  /** How long one result is reused, so bursts of probes cost one query. */
  cacheMs?: number;
  /**
   * The process's boot-time connection attempt while it is still running, or
   * null. Defaults to lib/prisma.ts `pendingBootConnect` when the default check
   * is used (an injected check does not go through the shared pool).
   */
  startup?: () => Promise<unknown> | null;
  /** Upper bound for waiting on `startup` before the check runs anyway. */
  startupWaitMs?: number;
  /** Clock seam for tests. */
  now?: () => number;
  /** The schema gate's state (lib/schemaGate.ts); injected in tests. */
  schemaState?: () => SchemaGateState;
}

/** Resolves when `promise` settles (either way) or after `ms`, whichever is first. */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return Promise.race([promise.then(() => undefined, () => undefined), elapsed]).finally(() =>
    clearTimeout(timer),
  );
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
 *
 * AT MOST ONE readiness query exists at a time, including after a timeout: the
 * response is bounded by `timeoutMs`, but the query it gave up on is tracked
 * until it actually settles, and until then every probe answers 503 without
 * touching the pool. Repeated probes during a database stall therefore hold one
 * of the API's three connections at most — never all of them.
 *
 * BOOT: while the process is still opening its first database connection
 * (lib/prisma.ts connectPrismaAtBoot), a check first waits for that attempt to
 * settle — at most `startupWaitMs` — and only then starts its `timeoutMs` clock.
 * A connection still being opened is not a stalled database, and the query would
 * queue behind it anyway. So a probe during boot answers within
 * startupWaitMs + timeoutMs (8s); afterwards the wait costs nothing.
 */
export function createReadinessHandler(options: ReadinessOptions = {}): RequestHandler {
  const timeoutMs = options.timeoutMs ?? 3_000;
  const checkDatabase = options.checkDatabase ?? createDatabaseCheck(prisma, timeoutMs);
  const startup = options.startup ?? (options.checkDatabase ? undefined : pendingBootConnect);
  const startupWaitMs = options.startupWaitMs ?? 5_000;
  const cacheMs = options.cacheMs ?? 5_000;
  const now = options.now ?? Date.now;
  const schema = options.schemaState ?? schemaGateState;

  let last: { at: number; result: DatabaseCheck } | undefined;
  let inFlight: Promise<DatabaseCheck> | undefined;
  /** The database query itself, until it SETTLES — outlives a timed-out check. */
  let query: Promise<unknown> | undefined;

  async function runCheck(): Promise<DatabaseCheck> {
    const booting = startup?.();
    if (booting) await settleWithin(booting, startupWaitMs);
    if (query) {
      console.error(
        "[health] database readiness check failed: previous query has not finished — not starting another",
      );
      return { status: "error", latencyMs: 0, checkedAt: new Date().toISOString() };
    }
    const started = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
    });
    const current = Promise.resolve().then(checkDatabase);
    query = current;
    void current
      .catch(() => undefined)
      .finally(() => {
        query = undefined;
      });
    let status: DatabaseCheck["status"] = "ok";
    try {
      await Promise.race([current, timeout]);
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
    const schemaState = schema();
    // An incompatible (or not yet verified) schema can never read as ready.
    const ready = database.status === "ok" && schemaPermits(schemaState);
    res.set("Cache-Control", "no-store");
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "unavailable",
      ok: ready,
      service: BRANDING.serviceName,
      checks: { database, schema: { status: schemaState.status } },
      timestamp: new Date().toISOString(),
    });
  };
}
