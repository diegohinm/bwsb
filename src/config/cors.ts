import type { CorsOptions } from "cors";

import { env } from "./env.js";

/**
 * The API's CORS policy: the configured frontend origin only, with cookies
 * allowed for that origin and for no other.
 *
 * A callback rather than a fixed string: with a string, `cors` stamps
 * `Access-Control-Allow-Origin: <frontend>` and `Access-Control-Allow-Credentials`
 * on EVERY response, whoever asked. With the callback a request from any other
 * origin gets no CORS headers at all — the browser blocks the read, and no
 * credentials grant is advertised to an origin that is not ours.
 *
 * Requests without an Origin header (curl, the worker, same-origin navigations)
 * are not CORS requests; they get no CORS headers and are otherwise handled
 * normally — authentication, not CORS, is what protects them.
 *
 * Its own module so tests can exercise the exact options server.ts installs
 * (importing server.ts would start listening).
 */

/** Origins compare without a trailing slash: `https://app.example/` is a typo. */
function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

/** The allowlist, parsed once from FRONTEND_ORIGIN (FRONTEND_URL is accepted too). */
export const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  normalizeOrigin(env.FRONTEND_ORIGIN),
]);

/** Whether a browser Origin header names an allowed frontend origin. */
export function isAllowedOrigin(origin: string | undefined | null): boolean {
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(normalizeOrigin(origin));
}

export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    // `true` reflects the request's Origin; `false` omits every CORS header.
    callback(null, isAllowedOrigin(origin));
  },
  credentials: true,
};
