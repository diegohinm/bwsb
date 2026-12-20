import { type NextFunction, type Request, type Response } from "express";

import {
  DATABASE_UNAVAILABLE_BODY,
  DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  isDatabaseUnavailableError,
} from "../lib/databaseErrors.js";
import { logRequestError } from "./requestLogging.js";

/**
 * Client errors raised by Express's own body parsing — malformed JSON (400,
 * `entity.parse.failed`), an oversized body (413) — carry a 4xx `status` and
 * `expose: true` (the http-errors convention). They are the client's mistake:
 * answering 500 told the client to retry a request that can never succeed and
 * logged a typo in a request body as an unhandled server error.
 */
function clientErrorStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const { status, expose } = err as { status?: unknown; expose?: unknown };
  return expose === true && typeof status === "number" && status >= 400 && status < 500
    ? status
    : null;
}

/** Fixed wording: the parser's own message would echo the client's input back. */
const CLIENT_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  400: "Malformed request body",
  413: "Request body too large",
};

/**
 * Generic Express error handler.
 *
 * Must keep all four parameters so Express recognizes it as an
 * error-handling middleware.
 */
export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) {
  const clientStatus = clientErrorStatus(err);
  if (clientStatus !== null) {
    // The access log line already records the status; this is not a fault.
    res.status(clientStatus).json({ error: CLIENT_ERROR_MESSAGES[clientStatus] ?? "Bad request" });
    return;
  }

  // Log the real error server-side (structured, redacted, with the request ID);
  // return a generic message to the client.
  logRequestError(err, req);

  // A database that cannot be reached is a dependency outage, not a bug in the
  // route: 503 + a fixed code, so the client (and an auditor) can tell the two
  // apart without server logs. Still an error — no route turns it into data.
  // The driver's message, which names the host, stays in the log above.
  if (isDatabaseUnavailableError(err)) {
    res.setHeader("Retry-After", String(DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS));
    res.status(503).json(DATABASE_UNAVAILABLE_BODY);
    return;
  }

  res.status(500).json({ error: "Internal server error" });
}
