import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { format } from "node:util";

import { pino, type DestinationStream, type Logger } from "pino";

import { BRANDING } from "../config/branding.js";
import { env } from "../config/env.js";
import type { LogLevel } from "../config/logLevel.js";
import { getBuildInfo } from "./buildInfo.js";

/**
 * THE logger for every bwsb process — API, jobs worker, Reddit worker and the
 * standalone `npm run <job>` scripts.
 *
 * One JSON object per line, on stdout (below `error`) and stderr (`error` and
 * `fatal`). No files, no transports, no agent: the platform (Render, Docker)
 * already collects both streams, and docs/LOGGING.md says how to read them.
 *
 * Every line carries:
 *   level, time (ISO-8601 UTC), service, role, environment, version, commit,
 *   hostname, pid, msg
 * plus, when one is active, the correlation of the work that produced it:
 *   requestId            inside an HTTP request (middleware/requestLogging.ts)
 *   jobName, jobRunId    inside a scheduled or standalone job (lib/jobRunner.ts)
 *
 * SECRETS AND PII. Three layers, because log lines come from three places:
 *   - structured fields: `redact` paths censor password/token/secret/cookie/
 *     authorization/email/body keys wherever code logs an object carrying
 *     them, and `redactFields` censors any (nested) key that names a
 *     credential and runs every string VALUE through `redactText` — so a
 *     connection string or token under an innocent key name is caught too;
 *   - errors: `serializeError` keeps a WHITELIST of fields (name, message,
 *     stack, code, status, cause) — never an error's arbitrary own properties,
 *     which is where HTTP clients and drivers keep request headers, query
 *     parameters and connection details;
 *   - free text: every message (including everything bridged from console.*
 *     and the one pino derives from a logged error) goes through `redactText`.
 * Request/response bodies, headers, cookies and query strings are never logged
 * in the first place — see middleware/requestLogging.ts.
 */

// ── Correlation context ─────────────────────────────────────────────────────

export interface LogContext {
  requestId?: string;
  jobName?: string;
  jobRunId?: string;
}

const contextStore = new AsyncLocalStorage<LogContext>();

/**
 * Run `fn` with `context` attached to every log line written inside it —
 * including lines written by code that knows nothing about logging (console.*
 * via the bridge, libraries), and across awaits.
 */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  return contextStore.run({ ...contextStore.getStore(), ...context }, fn);
}

export function currentLogContext(): LogContext | undefined {
  return contextStore.getStore();
}

/**
 * Open one job run's context: a fresh `jobRunId`, stamped with `jobName` on
 * everything logged inside `fn` — including the timer and promise callbacks it
 * starts (lease renewal, a lease watchdog), which inherit the context they were
 * created in. Opened by lib/jobRunner.ts per tick/run and by the Reddit worker
 * per cycle, BEFORE their lease is taken, so lease lines are correlated too.
 */
export function withJobRunContext<T>(jobName: string, fn: (jobRunId: string) => T): T {
  const jobRunId = randomUUID();
  return withLogContext({ jobName, jobRunId }, () => fn(jobRunId));
}

// ── Redaction ───────────────────────────────────────────────────────────────

export const REDACTED = "[REDACTED]";

/** Object keys censored at the top level and one level down (`*.key`). */
const SENSITIVE_KEYS = [
  "password",
  "passwordHash",
  "newPassword",
  "currentPassword",
  "token",
  "accessToken",
  "refreshToken",
  "idToken",
  "sessionToken",
  "secret",
  "clientSecret",
  "apiKey",
  "api_key",
  "authorization",
  "Authorization",
  "cookie",
  "cookies",
  "set-cookie",
  "email",
  "databaseUrl",
  "DATABASE_URL",
  "connectionString",
];

export const REDACT_PATHS = [
  ...SENSITIVE_KEYS.map((k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : `["${k}"]`)),
  ...SENSITIVE_KEYS.map((k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? `*.${k}` : `*["${k}"]`)),
  // Raw headers, should anything ever log a request or response object.
  "req.headers",
  "res.headers",
  "headers",
  // Request/response bodies (credentials, e-mail addresses, user content).
  "body",
  "*.body",
  "req.query",
];

/**
 * Patterns for secrets and PII inside free text. Order matters: credentials
 * inside a URL are removed before the e-mail rule could read `user:pw@host`.
 */
const TEXT_REDACTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  // postgres://user:PASSWORD@host → postgres://user:[REDACTED]@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, `$1:${REDACTED}@`],
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`],
  // JWTs — Supabase keys and many session tokens have this shape.
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
  // key=value, key: value, "key":"value" — when the key names a secret.
  [
    /\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|apikey|authorization|cookie|yt_session))(["']?\s*[:=]\s*["']?)[^\s&"',;}]+/gi,
    `$1$2${REDACTED}`,
  ],
  // OAuth callback parameters in a URL query string.
  [/([?&](?:code|state)=)[^\s&#"']+/gi, `$1${REDACTED}`],
  // E-mail addresses are PII.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]"],
];

/** Strip secrets and e-mail addresses out of a free-text string. */
export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of TEXT_REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * A field whose NAME says it holds a credential, whatever its casing or
 * separator: `client_secret`, `x-api-key`, `refresh_token`, `set-cookie`,
 * `serviceRoleKey`… Anchored at the end so counters such as `tokensExpired`
 * or `maxTokens` are not censored.
 */
const SENSITIVE_KEY =
  /(?:password|passwd|secret|token|api[_-]?key|(?:private|role)[_-]?key|authorization|cookies?|credentials?|connection[_-]?string|database[_-]?url|dsn)$/i;

/** Nesting below this is replaced by TRUNCATED rather than written unchecked. */
const MAX_FIELD_DEPTH = 6;
export const TRUNCATED = "[Truncated]";

function redactEntries(source: object, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    out[key] = SENSITIVE_KEY.test(key) && item != null ? REDACTED : redactFields(item, depth + 1);
  }
  return out;
}

/**
 * The safety net for structured fields: the `redact` paths only know exact key
 * names at two levels, so `{ url: process.env.DATABASE_URL }` or a provider's
 * `{ detail: "…api_key=…" }` would otherwise be written verbatim.
 *
 * Walks plain objects and arrays down to MAX_FIELD_DEPTH: a key that names a
 * credential is censored, every string goes through `redactText`, an Error
 * anywhere goes through `serializeError` (its own properties are where request
 * configs live), and anything with `toJSON` (Date, URL, Buffer) is checked in
 * the form JSON would write.
 */
export function redactFields(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) return serializeError(value);
  if (depth >= MAX_FIELD_DEPTH) return TRUNCATED;
  if (Array.isArray(value)) return value.map((item) => redactFields(item, depth + 1));
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") return redactFields(toJSON.call(value), depth + 1);
  return redactEntries(value, depth);
}

const MAX_CAUSE_DEPTH = 3;

/**
 * Serialize an error for the log: a WHITELIST of fields, every string redacted.
 *
 * Deliberately not pino's standard serializer, which copies all enumerable
 * properties — e.g. a fetch/HTTP error's request config with its headers, or a
 * driver error's connection parameters.
 */
export function serializeError(value: unknown, depth = 0): unknown {
  if (!(value instanceof Error)) {
    if (value === undefined || value === null) return value;
    return { message: redactText(typeof value === "string" ? value : format("%O", value)) };
  }
  const out: Record<string, unknown> = {
    type: value.name,
    message: redactText(value.message),
  };
  if (typeof value.stack === "string") out.stack = redactText(value.stack);
  const extra = value as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
  if (typeof extra.code === "string" || typeof extra.code === "number") out.code = extra.code;
  if (typeof extra.status === "number") out.status = extra.status;
  if (typeof extra.statusCode === "number") out.statusCode = extra.statusCode;
  if (value.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    out.cause = serializeError(value.cause, depth + 1);
  }
  return out;
}

// ── Logger construction ─────────────────────────────────────────────────────

/** Fields stamped on every line of this process. */
export function defaultLogBase(): Record<string, unknown> {
  const build = getBuildInfo();
  return {
    service: BRANDING.serviceName,
    role: env.SERVICE_ROLE,
    environment: env.NODE_ENV,
    version: build.version,
    commit: build.commit,
    hostname: hostname(),
    pid: process.pid,
  };
}

/**
 * stdout for everything below `error`, stderr for `error`/`fatal`.
 *
 * Synchronous on purpose: several paths end in `process.exit` (shutdown, an
 * uncaught exception, a standalone job), and the line explaining WHY a process
 * exited is the one that must not be lost in a buffer.
 */
function defaultDestination(): DestinationStream {
  return pino.multistream(
    [
      { level: "trace", stream: pino.destination({ dest: 1, sync: true }) },
      { level: "error", stream: pino.destination({ dest: 2, sync: true }) },
    ],
    { dedupe: true },
  );
}

export interface CreateLoggerOptions {
  level?: LogLevel;
  /** Replaces `defaultLogBase()` — tests pin it to stable values. */
  base?: Record<string, unknown>;
  /** Replaces stdout/stderr — tests capture lines here. */
  destination?: DestinationStream;
}

/**
 * `formatters.log`: every field through `redactFields`, except `err`/`error`,
 * which their serializer (`serializeError`) handles.
 */
function redactLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  const { err, error, ...rest } = fields;
  const out = redactEntries(rest, 0);
  if (err !== undefined) out.err = err;
  if (error !== undefined) out.error = error;
  return out;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  return pino(
    {
      level: options.level ?? env.LOG_LEVEL,
      base: options.base ?? defaultLogBase(),
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        // "level":"error", not "level":50 — searchable as text in Render.
        level: (label) => ({ level: label }),
        log: redactLogFields,
      },
      serializers: {
        err: serializeError,
        error: serializeError,
        // The final message — after printf-style interpolation, and also when
        // pino takes it from a logged error's `message` — is redacted text.
        msg: (msg: unknown) => (typeof msg === "string" ? redactText(msg) : msg),
      },
      redact: { paths: REDACT_PATHS, censor: REDACTED },
      // A fresh object each call: pino merges the log call's own fields INTO
      // it, so returning the store itself would let one line mutate the next.
      mixin: () => ({ ...contextStore.getStore() }),
    },
    options.destination ?? defaultDestination(),
  );
}

/**
 * The process-wide logger. A live binding: `useLoggerForTests` swaps it and
 * every importer sees the replacement at its next call.
 */
export let logger: Logger = createLogger();

/** Test seam: route the process logger to `next`; returns a restore function. */
export function useLoggerForTests(next: Logger): () => void {
  const previous = logger;
  logger = next;
  return () => {
    logger = previous;
  };
}

// ── console.* bridge ────────────────────────────────────────────────────────

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

const CONSOLE_LEVELS: Record<ConsoleMethod, "info" | "warn" | "error" | "debug"> = {
  log: "info",
  info: "info",
  warn: "warn",
  error: "error",
  debug: "debug",
};

/**
 * Prisma's `log: ["error", "warn"]` writes EVERY level through console.log,
 * tagged `prisma:error` / `prisma:warn`. Without this its database errors
 * would land at info, on stdout, invisible to a level filter.
 */
const PRISMA_TAGGED_LEVEL = /^prisma:(error|warn)\b/;

let restoreConsole: (() => void) | undefined;

/**
 * Route console.log/info/warn/error/debug through the logger, so the existing
 * `console.*` calls across the codebase (and in libraries such as Prisma) come
 * out as the same redacted, correlated JSON as everything else instead of as
 * bare text. An Error argument is serialized as `err`; the rest is formatted
 * exactly as console would format it and becomes `msg`.
 *
 * Installed by the process entrypoints only (lib/installLogging.ts, the job
 * script runner, the Reddit worker) — never on import of a library module, so
 * unit tests keep their own console. Idempotent; returns an uninstaller.
 */
export function installConsoleBridge(): () => void {
  if (restoreConsole) return restoreConsole;
  const originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  for (const method of Object.keys(CONSOLE_LEVELS) as ConsoleMethod[]) {
    const consoleLevel = CONSOLE_LEVELS[method];
    console[method] = (...args: unknown[]) => {
      const err = args.find((arg): arg is Error => arg instanceof Error);
      const rest = err ? args.filter((arg) => arg !== err) : args;
      const msg = rest.length > 0 ? format(...rest) : (err?.message ?? "");
      const tagged = PRISMA_TAGGED_LEVEL.exec(msg)?.[1] as "error" | "warn" | undefined;
      const level = tagged ?? consoleLevel;
      if (err) logger[level]({ err }, msg);
      else logger[level](msg);
    };
  }
  restoreConsole = () => {
    Object.assign(console, originals);
    restoreConsole = undefined;
  };
  return restoreConsole;
}
