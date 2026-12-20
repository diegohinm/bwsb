/**
 * "The database could not be reached" — told apart from every other failure.
 *
 * WHY IT MATTERS. Every public dashboard route reads the database only, and a
 * database failure there is deliberately an ERROR (never an empty or demo
 * answer — see routes/dashboard.routes.ts). But a generic 500 says nothing about
 * WHICH failure: an unreachable database, a pool exhausted for 20 s and a bug in
 * a query all read "Internal server error". An auditor looking at five public
 * endpoints answering 500 at once cannot tell "the API process has no route to
 * Postgres" from "the dashboard code is broken" without server logs.
 *
 * A connectivity failure is answered 503 with a fixed code instead
 * (middleware/errorHandler.ts). It is still an error — the panels still show
 * their error state, nothing is invented — it is just a NAMED one. The driver's
 * own message (which carries the database host) stays in the server log only.
 *
 * Detection is by `name` / `code` rather than `instanceof`: Prisma's error
 * classes are re-exported per generated client, and the `pg` pool used by the
 * session store throws plain Errors carrying a Node or SQLSTATE `code`.
 */

/** Prisma error codes that mean "no usable connection", not "bad query". */
const PRISMA_CONNECTIVITY_CODES = new Set([
  "P1001", // can't reach database server
  "P1002", // database server reached but timed out
  "P1008", // operations timed out
  "P1017", // server has closed the connection
  "P2024", // timed out fetching a new connection from the pool
]);

/** Node socket / DNS failures raised while opening a connection. */
const NODE_CONNECTIVITY_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);

/** SQLSTATE classes/codes that mean the server will not serve this session. */
const SQLSTATE_CONNECTIVITY_CODES = new Set([
  "08000", // connection_exception
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08006", // connection_failure
  "53300", // too_many_connections
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/** Messages `pg` uses for a connection that never opened or died mid-query. */
const PG_CONNECTIVITY_MESSAGE =
  /connection terminated|timeout exceeded when trying to connect|connection timeout|can't reach database server|server has closed the connection/i;

function readString(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = (value as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

function isConnectivityError(err: unknown): boolean {
  const name = readString(err, "name");
  // Prisma could not open (or re-open) its engine connection at all.
  if (name === "PrismaClientInitializationError") return true;

  const code = readString(err, "code") ?? readString(err, "errorCode");
  if (code) {
    if (PRISMA_CONNECTIVITY_CODES.has(code)) return true;
    if (NODE_CONNECTIVITY_CODES.has(code)) return true;
    if (SQLSTATE_CONNECTIVITY_CODES.has(code)) return true;
  }

  // pg-pool's connect timeout and an abruptly closed socket carry no code; a
  // validation error can quote user input, so its text is never matched.
  if (name === "PrismaClientValidationError") return false;
  const message = readString(err, "message");
  return !!message && PG_CONNECTIVITY_MESSAGE.test(message);
}

/**
 * True when `err` (or the error it wraps, one level down) means the database
 * could not be reached or would not hand out a connection.
 *
 * Deliberately narrow: a query error, a constraint violation or a validation
 * error is NOT connectivity — those stay 500s, because they are bugs.
 */
export function isDatabaseUnavailableError(err: unknown): boolean {
  if (isConnectivityError(err)) return true;
  const cause = typeof err === "object" && err !== null ? (err as { cause?: unknown }).cause : undefined;
  return cause !== undefined && cause !== err && isConnectivityError(cause);
}

/** The fixed public answer. Never carries the driver's message or the host. */
export const DATABASE_UNAVAILABLE_BODY = Object.freeze({
  error: "Database unavailable",
  code: "DATABASE_UNAVAILABLE",
});

/** Seconds a client should wait before retrying a 503 DATABASE_UNAVAILABLE. */
export const DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;
