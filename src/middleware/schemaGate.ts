import type { NextFunction, Request, Response } from "express";

import { schemaGateState, type SchemaGateState } from "../lib/schemaGate.js";

/**
 * Refuse application requests while the database schema is known to be
 * incompatible with this build.
 *
 * Without it, every request reaches a query that cannot succeed (a missing
 * table or column) and answers a 500 after a database round-trip. With it the
 * API answers 503 at once, touches nothing, and says only that the service is
 * not ready; what is missing is logged by the gate. Only the DEFINITIVE state
 * blocks: while verifying or when the check could not reach the database the
 * platform's health check already keeps traffic away, and a request that does
 * arrive is served as before.
 */
export function createSchemaGateMiddleware(schema: () => SchemaGateState = schemaGateState) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (schema().status !== "incompatible") {
      next();
      return;
    }
    res.set("Cache-Control", "no-store");
    res.set("Retry-After", "60");
    res.status(503).json({
      error: "service_unavailable",
      reason: "schema_incompatible",
      message: "The service is being updated. Please try again shortly.",
    });
  };
}

export const schemaGateMiddleware = createSchemaGateMiddleware();
