/**
 * Prisma connection-pool sizing per process role — THE CONNECTION BUDGET.
 *
 * All processes share ONE Supabase session-mode pooler (port 5432), whose pool
 * size is 15 on the current plan. In session mode every client connection holds
 * a server slot for as long as it is open, so the sum below must fit in 15 even
 * while Render runs the old and the new instance of both services side by side
 * during a deploy:
 *
 *   process         Prisma   pg session store   max
 *   bwsb-api           3            1              4
 *   bwsb-worker        2            -              2
 *   one deployment                                 6
 *   overlapping deploy (old + new of both)        12
 *   reserve: migrate deploy, one-off script         3
 *                                                  --
 *                                                  15
 *
 * The Prisma CLI never loads this module, so `prisma migrate deploy|status` run
 * through scripts/prisma-migrate.mjs (npm run db:setup / prisma:migrate:deploy /
 * prisma:status), which pins the migration to 1 connection with bounded
 * timeouts; scripts/__tests__/prisma-migrate.test.mjs checks it fits the reserve.
 *
 * Without an explicit `connection_limit` Prisma opens `2 × physical CPUs + 1`
 * connections — on a shared Render host that is the HOST's core count, not the
 * container's share, which alone can exceed the pooler.
 *
 * Timeouts (seconds, Prisma URL parameters):
 *   connect_timeout  opening one connection (DNS to the pooler can be slow)
 *   pool_timeout     waiting for a free pool slot before failing with P2024
 *   socket_timeout   one query; a hung query fails instead of wedging a request
 *                    or keeping a job "running" forever (which would make its
 *                    loop skip every later tick)
 *
 * A parameter already present in DATABASE_URL always WINS — these are defaults,
 * so an operator can still raise e.g. socket_timeout for a long backfill. See
 * docs/RELIABILITY.md.
 */

export type PoolRole = "api" | "worker" | "all";

/** Supabase session-pooler "Pool Size" on the current plan (Database settings). */
export const SUPABASE_POOL_SIZE = 15;
/** The API's pg pool for connect-pg-simple (lib/sessionStore.ts). */
export const SESSION_STORE_POOL_MAX = 1;

/**
 * Client-side limit on one session-store query. `socket_timeout` in
 * DATABASE_URL is a Prisma parameter the pg driver ignores, so without this a
 * hung session lookup would hold the request — and the pool's only connection —
 * open indefinitely. Kept under the API's Prisma socket_timeout.
 */
export const SESSION_STORE_QUERY_TIMEOUT_MS = 10_000;
/** Slots kept free for `prisma migrate deploy` and one-off scripts. */
export const CONNECTION_RESERVE = 3;

export interface PrismaPoolSettings {
  connection_limit: number;
  pool_timeout: number;
  connect_timeout: number;
  socket_timeout: number;
}

export const PRISMA_POOL_DEFAULTS: Readonly<Record<PoolRole, PrismaPoolSettings>> = {
  // Serves user requests: fail a request fast rather than queue it for long.
  api: { connection_limit: 3, pool_timeout: 10, connect_timeout: 10, socket_timeout: 30 },
  // Staggered jobs, mostly sequential queries: few connections, patient waits.
  worker: { connection_limit: 2, pool_timeout: 30, connect_timeout: 10, socket_timeout: 300 },
  // Local development (API + jobs in one process) and one-off scripts.
  all: { connection_limit: 3, pool_timeout: 20, connect_timeout: 10, socket_timeout: 300 },
};

export interface ResolvedPrismaPool {
  /** DATABASE_URL with the missing defaults appended; undefined when unset. */
  url: string | undefined;
  /** The values Prisma will actually use (URL parameter or default). */
  effective: Record<keyof PrismaPoolSettings, string>;
}

/**
 * Append the role's defaults for every pool parameter DATABASE_URL does not
 * already set.
 *
 * Existing parameters are never re-serialized — the string is only appended
 * to — so a password or an `options=` value reaches Prisma byte for byte. An
 * unparseable URL is returned untouched: Prisma reports that error itself, and
 * this module must never be the place a connection string gets logged.
 */
export function resolvePrismaPool(
  databaseUrl: string | undefined,
  role: PoolRole,
): ResolvedPrismaPool {
  const defaults = PRISMA_POOL_DEFAULTS[role];
  const effective = Object.fromEntries(
    Object.entries(defaults).map(([k, v]) => [k, String(v)]),
  ) as ResolvedPrismaPool["effective"];

  if (!databaseUrl || databaseUrl.trim().length === 0) return { url: undefined, effective };

  let present: URLSearchParams;
  try {
    present = new URL(databaseUrl).searchParams;
  } catch {
    return { url: databaseUrl, effective };
  }

  const missing: string[] = [];
  for (const key of Object.keys(defaults) as (keyof PrismaPoolSettings)[]) {
    const value = present.get(key);
    if (value !== null && value.trim().length > 0) {
      effective[key] = value;
    } else if (!present.has(key)) {
      missing.push(`${key}=${defaults[key]}`);
    }
  }
  if (missing.length === 0) return { url: databaseUrl, effective };

  const hashAt = databaseUrl.indexOf("#");
  const base = hashAt === -1 ? databaseUrl : databaseUrl.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : databaseUrl.slice(hashAt);
  const separator = !base.includes("?") ? "?" : /[?&]$/.test(base) ? "" : "&";
  return { url: `${base}${separator}${missing.join("&")}${fragment}`, effective };
}

/**
 * The table at the top of this file, computed from the defaults — so a change
 * to any pool size is checked against the pooler by a unit test, not by an
 * outage.
 */
export function connectionBudget(): {
  perDeployment: number;
  overlappingDeploy: number;
  withReserve: number;
  poolSize: number;
} {
  const api = PRISMA_POOL_DEFAULTS.api.connection_limit + SESSION_STORE_POOL_MAX;
  const worker = PRISMA_POOL_DEFAULTS.worker.connection_limit;
  const perDeployment = api + worker;
  const overlappingDeploy = 2 * perDeployment;
  return {
    perDeployment,
    overlappingDeploy,
    withReserve: overlappingDeploy + CONNECTION_RESERVE,
    poolSize: SUPABASE_POOL_SIZE,
  };
}

/** One log line, no host, no credentials. */
export function describePrismaPool(role: PoolRole, effective: ResolvedPrismaPool["effective"]): string {
  return (
    `[prisma] pool role=${role} connection_limit=${effective.connection_limit} ` +
    `pool_timeout=${effective.pool_timeout}s connect_timeout=${effective.connect_timeout}s ` +
    `socket_timeout=${effective.socket_timeout}s`
  );
}
