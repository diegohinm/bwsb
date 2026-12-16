import type { NextFunction, Request, Response } from "express";

/**
 * `Cache-Control: no-store` for responses that carry a user's own data or a
 * session cookie (/auth, the personal /api routes). No browser, proxy or CDN
 * may keep a copy that a later visitor of the same machine or cache could read.
 */
export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Cache-Control", "no-store");
  next();
}
