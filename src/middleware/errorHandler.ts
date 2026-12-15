import { type NextFunction, type Request, type Response } from "express";

import { logRequestError } from "./requestLogging.js";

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
  // Log the real error server-side (structured, redacted, with the request ID);
  // return a generic message to the client.
  logRequestError(err, req);
  res.status(500).json({ error: "Internal server error" });
}
