import { PrismaClient } from "@prisma/client";
import { env, isProduction } from "../config/env.js";
import { resolvePrismaPool } from "../config/databasePool.js";
import { assertJobLeaseHeld } from "./leaseFence.js";

/**
 * The one Prisma client for this project.
 *
 * SERVER-SIDE ONLY. Connects with DATABASE_URL, which is never exposed to the
 * frontend. Every consumer — the Express API, the ingestion worker, jobs,
 * repositories and scripts — imports THIS instance. Never construct a
 * PrismaClient in a route, repository or job: each one opens its own connection
 * pool, and Supabase's connection limit is quickly exhausted.
 *
 * Pool size and timeouts come from config/databasePool.ts (per SERVICE_ROLE,
 * overridable by parameters already in DATABASE_URL). Read from process.env,
 * not `env.DATABASE_URL`: that getter throws when the variable is missing, and
 * importing this module must stay possible in tests without a database.
 *
 * Cached on globalThis in development so tsx's watch-mode reloads reuse a single
 * pool instead of leaking one per restart.
 *
 * LEASE FENCE: every query first checks lib/leaseFence.ts, so an exclusive job
 * that lost its lease cannot write (or move a checkpoint) after another worker
 * instance took the job over. Outside a leased job the check is a no-op; the
 * extension adds no connection and no query.
 */
/** Effective pool settings of this process — logged at boot, never the URL. */
export const prismaPool = resolvePrismaPool(process.env.DATABASE_URL, env.SERVICE_ROLE);

function createPrismaClient() {
  return new PrismaClient({
    log: isProduction ? ["error"] : ["error", "warn"],
    ...(prismaPool.url ? { datasourceUrl: prismaPool.url } : {}),
  }).$extends({
    name: "jobLeaseFence",
    query: {
      $allOperations({ args, query }) {
        assertJobLeaseHeld();
        return query(args);
      },
    },
  });
}

const globalForPrisma = globalThis as unknown as {
  prisma: ReturnType<typeof createPrismaClient> | undefined;
};

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (!isProduction) {
  globalForPrisma.prisma = prisma;
}

/**
 * Close the connection pool. Safe to call more than once.
 *
 * Called from the API and worker shutdown handlers so a SIGTERM (a Render
 * redeploy, a local Ctrl-C) returns connections to Supabase instead of leaving
 * them to time out.
 *
 * IDEMPOTENT BY LATCH, not just by Prisma's own tolerance: the promise of the
 * first call is reused, so two shutdown paths racing each other produce one
 * disconnect rather than two. Long-running processes must never call this
 * outside shutdown — a `$disconnect` after each request or job forces the next
 * caller to reopen a pooler session, which is the opposite of what a shared
 * pool is for.
 */
let disconnectPromise: Promise<void> | null = null;

export async function disconnectPrisma(): Promise<void> {
  disconnectPromise ??= prisma
    .$disconnect()
    .catch((err: unknown) =>
      console.error(
        "[prisma] error during disconnect:",
        err instanceof Error ? err.message : err,
      ),
    )
    .then(() => undefined);
  return disconnectPromise;
}

/** Test seam: forget that a disconnect happened. */
export function resetDisconnectLatchForTests(): void {
  disconnectPromise = null;
}

/**
 * Open the pool at boot instead of on the first query.
 *
 * Prisma connects lazily, so the first request after a start — typically the
 * deploy's own /health/ready smoke check — paid the whole connection setup
 * (TCP, TLS, Postgres auth) inside its 3s readiness bound. Against a remote
 * Supabase from a local container that setup alone measured ~2.5s, and the
 * readiness check after it ~1.7s, so the first probe was always a 503.
 *
 * Called fire-and-forget by the API at boot: it never delays the port and it
 * NEVER rejects. A failure is logged; Prisma connects again on the next query,
 * and /health/ready reports the database until one succeeds. One attempt per
 * process (latched), bounded by the pool's connect_timeout
 * (config/databasePool.ts). `/health/ready` waits for it while it is pending
 * (see pendingBootConnect).
 */
let bootConnect: Promise<void> | null = null;
let bootConnectSettled = false;

export function connectPrismaAtBoot(
  connect: () => Promise<void> = () => prisma.$connect(),
): Promise<void> {
  if (bootConnect) return bootConnect;
  const started = Date.now();
  bootConnect = Promise.resolve()
    .then(connect)
    .then(
      () => console.log(`[prisma] pool connected at boot in ${Date.now() - started}ms`),
      (err: unknown) =>
        console.error(
          "[prisma] boot connection failed — the next query retries; /health/ready reports it:",
          err instanceof Error ? err.message : err,
        ),
    )
    .finally(() => {
      bootConnectSettled = true;
    });
  return bootConnect;
}

/** The boot connection attempt while it is still running; null before and after. */
export function pendingBootConnect(): Promise<void> | null {
  return bootConnect && !bootConnectSettled ? bootConnect : null;
}

/** Test seam: forget the boot connection attempt. */
export function resetBootConnectForTests(): void {
  bootConnect = null;
  bootConnectSettled = false;
}

/**
 * Default hard deadline for a graceful shutdown. Render sends SIGKILL 30s after
 * SIGTERM (its default grace period); exiting on our own first means the log
 * says WHAT was still running instead of ending mid-line.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 25_000;

export interface ShutdownHandlerOptions {
  /** Process name used in shutdown logs ("api", "worker"). */
  label: string;
  /** Process-specific cleanup, awaited BEFORE the pool is closed. */
  onSignal?: (signal: string) => Promise<void> | void;
  /** Exit with code 1 if the graceful path has not finished by then. */
  timeoutMs: number;
  /** Injectable for tests; defaults to disconnectPrisma. */
  disconnect?: () => Promise<void>;
  /** Injectable for tests; defaults to process.exit. */
  exit?: (code: number) => void;
}

/**
 * The shutdown sequence, separated from signal wiring so it can be tested:
 *
 *   1. onSignal — stop taking work (close the HTTP server, stop schedulers) and
 *      let in-flight work finish while the pool is still open;
 *   2. disconnect Prisma;
 *   3. exit 0.
 *
 * A hard deadline runs beside it: if any step hangs (a request that never ends,
 * a job stuck on an upstream), the process exits 1 at `timeoutMs` — inside the
 * platform's grace period — instead of being SIGKILLed with no explanation.
 * Work abandoned that way is safe to abandon: job writes are idempotent and job
 * leases expire on their own (see lib/jobRunner.ts).
 */
export function createShutdownHandler(
  options: ShutdownHandlerOptions,
): (signal: string) => Promise<void> {
  const { label, onSignal, timeoutMs, disconnect = disconnectPrisma } = options;
  const exitProcess = options.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;
  let exited = false;
  const exitOnce = (code: number): void => {
    if (exited) return;
    exited = true;
    exitProcess(code);
  };

  return async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    const deadline = setTimeout(() => {
      console.error(
        `[${label}] shutdown did not finish within ${timeoutMs}ms after ${signal} — forcing exit`,
      );
      exitOnce(1);
    }, timeoutMs);
    // Never the reason the process stays alive.
    deadline.unref?.();

    try {
      // Schedulers and servers stop FIRST, while the pool is still open, so
      // in-flight work can finish its writes.
      await onSignal?.(signal);
    } catch (err) {
      console.error(
        `[${label}] error during shutdown:`,
        err instanceof Error ? err.message : err,
      );
    }

    try {
      await disconnect();
    } catch (err) {
      console.error(
        `[${label}] error closing the database pool:`,
        err instanceof Error ? err.message : err,
      );
    }
    clearTimeout(deadline);
    if (exited) return;
    console.log(`[${label}] stopped (${signal}).`);
    exitOnce(0);
  };
}

/**
 * Register SIGTERM/SIGINT handlers that disconnect Prisma and then exit.
 *
 * `beforeExit` is deliberately not used: it does not fire on signals, and Prisma
 * removed its own `beforeExit` hook in v5.
 *
 * @param label     Process name used in shutdown logs ("api", "worker").
 * @param onSignal  Optional process-specific cleanup, awaited BEFORE Prisma is
 *                  disconnected so in-flight work can still write to the
 *                  database.
 * @param options   `timeoutMs`: hard deadline for the whole sequence; must be
 *                  shorter than the platform's grace period (Render 30s, the
 *                  compose stop_grace_period of each service).
 */
let shutdownRegistered = false;

export function registerPrismaShutdown(
  label: string,
  onSignal?: (signal: string) => Promise<void> | void,
  options: { timeoutMs?: number } = {},
): void {
  // ONE registration per process. A second call — from a stray import, a test
  // that loads the entrypoint twice — would add a second pair of handlers and
  // run the whole teardown twice.
  if (shutdownRegistered) {
    console.warn(`[${label}] shutdown handlers already registered — ignoring duplicate call`);
    return;
  }
  shutdownRegistered = true;

  const shutdown = createShutdownHandler({
    label,
    onSignal,
    timeoutMs: options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
  });

  // `once`, not `on`: a second Ctrl-C should reach the default handler and kill
  // a wedged process rather than being swallowed by the in-progress shutdown.
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

/** Test seam: allow a fresh registration. */
export function resetShutdownRegistrationForTests(): void {
  shutdownRegistered = false;
}

/**
 * Last-resort logging for promises nobody handled.
 *
 * This is a NET, NOT A FIX. Every known floating promise in this codebase has
 * its own catch; if this handler ever fires in normal operation, that is a bug
 * to find, not a condition to tolerate. It exists so the failure is named in
 * the log instead of arriving as a bare stack trace, and — for an uncaught
 * exception, where the process state really is unknown — so shutdown is
 * orderly rather than abrupt.
 */
export function registerProcessSafetyNet(label: string): void {
  process.on("unhandledRejection", (reason) => {
    console.error(
      `[${label}] unhandled rejection — this is a bug, not an expected condition:`,
      reason instanceof Error ? `${reason.name}: ${reason.message}` : reason,
    );
  });

  process.on("uncaughtException", (err) => {
    console.error(`[${label}] uncaught exception:`, err);
    void disconnectPrisma().finally(() => process.exit(1));
  });
}
