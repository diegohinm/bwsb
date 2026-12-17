import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Request, RequestHandler } from "express";
import type { Logger } from "pino";
import { pinoHttp } from "pino-http";

import { logger as processLogger, redactText, withLogContext } from "../lib/logger.js";

/**
 * HTTP access logging and request correlation (replaces morgan).
 *
 * For every request:
 *   - a request ID is resolved (see `resolveRequestId`), echoed back as the
 *     `X-Request-Id` response header and stamped on every log line written
 *     while the request is handled — by route code, services, console.* via the
 *     bridge, and the error handler;
 *   - ONE completion line is written when the response finishes:
 *       {"requestId","method","route","statusCode","durationMs",
 *        "msg":"request completed"}
 *     at info (<400), warn (4xx) or error (5xx).
 *
 * What is deliberately NOT logged: headers (cookies, authorization, the admin
 * and worker secrets), the query string (OAuth `code`/`state`, e-mail
 * look-ups), request and response bodies, client IPs and user identifiers.
 *
 * `route` is the matched Express pattern (`/api/tickers/:ticker`), never the
 * raw path: the pattern set is bounded, and a raw path can carry a Reddit
 * handle (`/api/arena/banbets/user/:handle`). Requests that matched no route
 * get `route: "unmatched"` plus a redacted, truncated `path`.
 *
 * The health PROBES — GET/HEAD /health (liveness: Render's healthCheckPath, the
 * Docker healthcheck) and GET/HEAD /health/ready (readiness: deploy smoke tests,
 * uptime monitors) — get no access line: they are polled on a timer, and one
 * line per probe would bury everything else. They still get a request ID; an
 * error inside one is still logged by the error handler, and a failed readiness
 * check logs its own cause (routes/health.routes.ts). /health/metrics is not a
 * probe — it is an operator-only endpoint, and its access lines (a 403 above
 * all) are kept.
 */

export const REQUEST_ID_HEADER = "x-request-id";

/**
 * Accept an upstream request ID only when it is short and boring: letters,
 * digits and `.`, `_`, `:`, `-`, at most 128 characters. Anything else —
 * missing, repeated, too long, containing spaces, CR/LF or quotes — is
 * replaced by a fresh UUID, so a client can neither inject into the response
 * header nor forge multi-line log content.
 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function resolveRequestId(incoming: unknown): string {
  return typeof incoming === "string" && SAFE_REQUEST_ID.test(incoming)
    ? incoming
    : randomUUID();
}

export const UNMATCHED_ROUTE = "unmatched";
const MAX_LOGGED_PATH = 200;

/**
 * Where a matched route is mounted. Inside the router `req.baseUrl` says so;
 * once an error has propagated out of it (asyncHandler → next(err)) Express has
 * restored `baseUrl` to the parent's, so the prefix is recovered as the leading
 * segments of the URL that the route pattern does not account for. Patterns
 * with wildcards/optionals cannot be counted that way and get no prefix.
 */
function mountPrefix(req: Request, routePath: string): string {
  if (req.baseUrl) return req.baseUrl;
  if (/[*?+()]/.test(routePath)) return "";
  const urlSegments = (req.originalUrl ?? req.url ?? "").split("?")[0].split("/").filter(Boolean);
  const routeSegments = routePath.split("/").filter(Boolean);
  const extra = urlSegments.length - routeSegments.length;
  return extra > 0 ? `/${urlSegments.slice(0, extra).join("/")}` : "";
}

/** `{ route }` for a matched request; `{ route: "unmatched", path }` otherwise. */
export function routeFields(req: Request): { route: string; path?: string } {
  const routePath: unknown = req.route?.path;
  if (typeof routePath === "string") {
    return { route: `${mountPrefix(req, routePath)}${routePath}` || "/" };
  }
  const rawPath = (req.originalUrl ?? req.url ?? "").split("?")[0];
  return { route: UNMATCHED_ROUTE, path: redactText(rawPath).slice(0, MAX_LOGGED_PATH) };
}

/**
 * Log an error that is about to become a generic 500: once, with its stack
 * (redacted by the logger's error serializer), correlated to the request — the
 * client can quote the X-Request-Id header. Used by middleware/errorHandler.ts
 * and by lib/response.ts#asyncHandler, which answers route errors itself.
 */
export function logRequestError(err: unknown, req: Request): void {
  processLogger.error(
    {
      err,
      requestId: req.id === undefined ? undefined : String(req.id),
      method: req.method,
      ...routeFields(req),
    },
    "unhandled request error",
  );
}

function completionFields(req: IncomingMessage, res: ServerResponse, durationMs: number) {
  const request = req as Request;
  return {
    requestId: String(request.id),
    method: request.method,
    ...routeFields(request),
    statusCode: res.statusCode,
    durationMs,
  };
}

/** The two public probes served by routes/health.routes.ts#createHealthProbeRouter. */
const HEALTH_PROBE_PATHS: ReadonlySet<string> = new Set(["/health", "/health/ready"]);

export function isHealthProbe(req: Pick<IncomingMessage, "method" | "url">): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  // Express routing is not strict, so `/health/` is the same route as `/health`.
  const path = (req.url ?? "").split("?")[0].replace(/(.)\/+$/, "$1");
  return HEALTH_PROBE_PATHS.has(path);
}

/**
 * The two middlewares to mount FIRST in server.ts: pino-http, then the one that
 * opens the request's log context so everything downstream is correlated.
 */
export function requestLogging(options: { logger?: Logger } = {}): RequestHandler[] {
  const httpLogger = pinoHttp({
    logger: options.logger ?? processLogger,
    genReqId: (req, res) => {
      const id = resolveRequestId(req.headers[REQUEST_ID_HEADER]);
      res.setHeader("X-Request-Id", id);
      return id;
    },
    // Raw req/res objects are never serialized: no headers, no query, no body.
    wrapSerializers: false,
    serializers: { req: () => undefined, res: () => undefined },
    autoLogging: { ignore: (req: IncomingMessage) => isHealthProbe(req) },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
    customSuccessMessage: () => "request completed",
    customErrorMessage: () => "request failed",
    customSuccessObject: (req, res, val: { responseTime: number }) =>
      completionFields(req, res, val.responseTime),
    // The error itself is logged once, with its stack, by middleware/errorHandler.ts.
    customErrorObject: (req, res, _err, val: { responseTime: number }) =>
      completionFields(req, res, val.responseTime),
  });

  const openLogContext: RequestHandler = (req, _res, next) => {
    withLogContext({ requestId: String(req.id) }, next);
  };

  return [httpLogger as unknown as RequestHandler, openLogContext];
}
