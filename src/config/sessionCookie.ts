import { isProduction } from "./env.js";

/**
 * Flags for every session cookie this API sets: the `yt_session` login cookie
 * and the legacy OAuth-handshake cookie (lib/sessionStore.ts). One definition so
 * the two cannot drift apart.
 *
 *   httpOnly  never readable from page JavaScript, so XSS cannot steal it.
 *   secure    HTTPS-only in production (Render terminates TLS; `trust proxy`
 *             makes Express see the request as secure). Off locally, where the
 *             API runs on plain http://localhost.
 *   sameSite  "lax": not sent on cross-site subrequests (CSRF), still sent on
 *             top-level navigations such as the OAuth redirect back to us.
 *   maxAge    30 days; the server-side row expires at the same instant.
 *   path      "/": one cookie for /auth and /api.
 */

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Name of the legacy express-session cookie (lib/sessionStore.ts). Defined here
 * so POST /auth/logout can clear it without importing the session store, which
 * opens its pg pool at import.
 */
export const LEGACY_SESSION_COOKIE_NAME = "yp_oauth.sid";

export interface SessionCookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  path: "/";
  maxAge: number;
}

export function sessionCookieOptions(production: boolean = isProduction): SessionCookieOptions {
  return {
    httpOnly: true,
    secure: production,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_MS,
  };
}

/**
 * The same attributes without an expiry, for `res.clearCookie`: a browser only
 * replaces a cookie set with matching attributes, and Express supplies the
 * already-expired date itself.
 */
export function clearSessionCookieOptions(
  production: boolean = isProduction,
): Omit<SessionCookieOptions, "maxAge"> {
  const { httpOnly, secure, sameSite, path } = sessionCookieOptions(production);
  return { httpOnly, secure, sameSite, path };
}
