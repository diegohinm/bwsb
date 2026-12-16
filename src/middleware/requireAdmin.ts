import type { NextFunction, Request, Response } from "express";

import { safeEqual } from "../lib/safeEqual.js";

/**
 * requireAdmin
 *
 * Guard for admin-only endpoints (e.g. manual Reddit-verification review). Auth
 * is a shared secret passed in the `x-admin-secret` header, compared against
 * ADMIN_SECRET. This is intentionally NOT tied to normal user sessions — public
 * users must never reach these routes.
 *
 * FAILS CLOSED: returns 403 when ADMIN_SECRET is unset (admin disabled) or the
 * header is missing/incorrect. The comparison is constant-time and the secret
 * is never logged.
 *
 * ADMIN_SECRET is read from process.env at call time (dotenv has already
 * populated it), like requireWorkerSecret, so the guard can be exercised with
 * and without a configured secret.
 */
export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const expected = process.env.ADMIN_SECRET?.trim();
  const provided = req.header("x-admin-secret");

  if (!expected || !provided || !safeEqual(provided, expected)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  next();
}
