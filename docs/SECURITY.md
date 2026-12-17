# Security

How the API decides who may do what, and the settings that back it up.
Tests that pin each rule are listed at the end.

## Access policy

Read-only market and community data is **public by design** (the product works
without an account). Everything else has an explicit guard:

| Surface | Guard | Failure |
|---|---|---|
| Public reads (`/api/tickers`, `/pulse`, `/bets`, `/arena/*` boards, …) | none | — |
| Personal data (`/api/me*`, `/account`, `/watchlist`, `/my-alerts`, `/notifications`, `/portfolio*`, `/competition*`, `/reddit-verification/*`, `/arena/bets*`, `/arena/tournaments/:id/join`) | `requireAuth` (yt_session cookie) | 401 |
| Expensive writes: `POST /api/backtests/run`, `POST /api/alerts/generate` | `requireAuth` + per-IP rate limit | 401 / 429 |
| Demo-account writes: `POST /api/alert-rules`, `/api/webhooks` (all methods) | `requireAdmin` (`x-admin-secret`) | 403 |
| Admin review: `/admin/reddit-verifications*`, Reddit diagnostics config | `requireAdmin` | 403 |
| Operator diagnostics: `GET /health/metrics`, `GET /api/ingestion/status`, Reddit provider diagnostics | `requireInternalOrAdmin` (open outside production; in production `x-admin-secret` or an `ADMIN_EMAILS` session) | 403 |
| Worker → API: `/internal/runtime-config`, `/api/internal/reddit/events` | `requireWorkerSecret` (Bearer `WORKER_INTERNAL_SECRET`) | 401; 503 when unset |
| Liveness / readiness: `/health`, `/health/ready`, `/version` | none (platform probes) | — |

**Ownership.** Personal routes never take a user id from the body, path or
query: every repository call receives `req.user.id` from the session, and the
repository matches mutations on `{ id, userId }` — another user's row is a 404.

**Fail closed.** `requireAdmin` and `requireWorkerSecret` refuse everything
when their secret is unset; with `ADMIN_EMAILS` unset nobody is an admin. All
shared-secret comparisons are constant-time (`lib/safeEqual.ts`) and never
logged.

## Browser-facing settings

- **CORS** (`config/cors.ts`): only `FRONTEND_ORIGIN` is allowed, with
  credentials. Any other origin gets no CORS headers at all (no
  `Access-Control-Allow-Credentials`); never `*`.
- **Headers** (`config/securityHeaders.ts`): helmet defaults (HSTS, nosniff,
  X-Frame-Options, Referrer-Policy, CORP same-origin, no X-Powered-By) with a
  JSON-API CSP: `default-src 'none'; frame-ancestors 'none'; base-uri 'none';
  form-action 'none'`. `/auth` and personal responses are `Cache-Control:
  no-store`.
- **Cookies** (`config/sessionCookie.ts`, one definition for `yt_session` and
  the legacy OAuth cookie): HttpOnly, SameSite=Lax, Secure in production,
  path `/`, 30 days; the server-side row expires at the same time.
- **Sessions**: opaque random token, only its sha256 is stored. Every login
  (email, set-password, Google) issues a new token and revokes the one the
  browser presented. Logout deletes the `yt_session` row, destroys the legacy
  OAuth express-session (`yp_oauth.sid`) in its store, and expires both
  cookies. The legacy session is regenerated on Reddit login. Password
  change revokes every other session; password reset revokes all of them.
- **trust proxy** (`config/trustProxy.ts`): a hop count, never `true`. Default
  1 in production (Render's proxy), override with `TRUST_PROXY_HOPS`.
  `req.ip` is then the real client, which keys the rate limiters, and Secure
  cookies work behind TLS termination.

## Database (Supabase Data API)

The browser never talks to Postgres: bwsb connects as the tables' owner and
bypasses RLS. Every `public` table has Row Level Security on with **no**
policies, and every view is revoked from `PUBLIC`/`anon`/`authenticated`, so
the project's Data API (anon key) reads and writes nothing. New migrations
must keep this (prisma/README.md); `scripts/__tests__/migrations-rls.test.mjs`
fails otherwise. `20261217120000_enable_rls_remaining_tables` closed the 16
tables and 1 view that earlier migrations had left open.

## Rate limits (per client IP, in memory, fixed window)

| Endpoint | Limit |
|---|---|
| `POST /auth/email/login` | 20 / 15 min |
| `POST /auth/email/start` (registration) | 10 / 15 min per IP + 5 / 15 min per address |
| `POST /auth/password-reset/start` | 10 / 15 min |
| `POST /auth/email/set-password`, `/auth/password-reset/complete` | 20 / 15 min (shared) |
| `GET /auth/reddit`, `/auth/reddit/callback`, `/auth/google`, `/auth/google/callback` (OAuth login) | 30 / 15 min (shared) |
| `PATCH /api/me/profile` · `POST /api/me/change-password` · avatar | 20 · 5 · 10 / 15 min |
| `POST /api/backtests/run` | 20 / 15 min |
| `POST /api/alerts/generate` | 10 / 15 min |
| `POST /api/bets/extract-text` | 30 / min |
| `GET /api/search`, `/api/search/tickers` | 120 / min (shared) |
| `GET /api/arena/bets` (incl. the raw-SQL `feed=1` query) | 120 / min |
| `GET /api/arena/tournaments` · `/api/arena/tournaments/:id/standings` | 120 · 120 / min |

The endpoints the frontend polls (pulse, ticker strip, quotes, discussion)
have **no** limiter, so polling cannot be throttled. The
championship list is polled every 30 s (standings refetch with it), a few
requests per tab per minute, so its 120 / min budget covers many tabs behind
one address while still bounding the raw aggregate queries. 429
responses carry `Retry-After`. The buckets are per process; a second API
instance would need a shared store.

The discussion WebSocket accepts client frames of at most 4 KiB.

## Secrets

- Never in Git: `.env*` is ignored except the credential-free `*.example`
  templates; Render values are `sync: false` / `generateValue`.
- Never in images: `.dockerignore` excludes `.env*`.
- Never in logs: see LOGGING.md (key- and value-level redaction; no headers,
  cookies, bodies or query strings in access logs). Error responses are a
  generic `{"error":"Internal server error"}`.
- Never in the frontend: fwsb reads only `VITE_API_BASE_URL`,
  `VITE_ENABLE_EXTENDED_HOURS`, the optional public Community links
  `VITE_X_URL`/`VITE_REDDIT_URL` and build metadata — all public values,
  documented in `fwsb/.env.example`. No test enforces this list; review any new
  `import.meta.env` use (it is compiled into the public bundle).
- `APP_SESSION_SECRET`: a production API refuses to start without it or with
  the development fallback (the worker does not need it).

## Dependencies

`npm audit --omit=dev --audit-level=high` passes in both projects (bwsb: 0
findings of any severity). Upgrades made for it, 2026-12:

- `nodemailer` 9 → 10: the only fix for its HIGH advisories (no 9.x fix
  exists). Its only breaking change is Node ≥ 20; CI and the Docker image use
  Node 22.
- `zod` 3 → 4: no 3.x fix exists. Used only for environment parsing
  (`config/env.ts`, `config/logLevel.ts`); the schemas behave identically (the
  test suite covers defaults, transforms and error reporting).
- `overrides` for `@prisma/config` → `deepmerge-ts@^8.0.2`, `effect@^3.22.6`:
  the advisories are in the Prisma CLI's config loader, and the only other fix
  is Prisma 7, a breaking migration this project does not need. Only the
  `deepmerge` export is used, which v8 keeps.
- Non-breaking patch/minor updates via `npm audit fix` (express, body-parser,
  qs, proxy-addr, multer, ws; react-router, vite in fwsb).

Remaining, accepted: fwsb **development-only** findings (vitest/tinypool,
@vitest/mocker, semver via tooling) need a vitest major. They never ship in
the static bundle Vercel serves and are not part of the production audit.

## Tests

| Rule | Test |
|---|---|
| 401 on personal / expensive routes, 403 on admin routes (unset, missing, wrong, prefix secret); `/api/ingestion/status` over HTTP under production rules (403 anonymous / non-admin, admitted by secret or `ADMIN_EMAILS`) | `src/middleware/__tests__/accessControl.test.ts` |
| Ownership (A cannot read or change B's rows; body user ids ignored) | `src/routes/__tests__/ownership.test.ts` |
| CORS allow + rejection (simple and preflight) | `src/config/__tests__/cors.test.ts` |
| Cookie flags; logout expires both cookies and destroys the legacy session | `src/config/__tests__/sessionCookie.test.ts` |
| 429, Retry-After, per-client buckets behind the proxy, XFF spoofing; OAuth login, Arena feed and standings limits | `src/middleware/__tests__/rateLimit.test.ts` |
| Security headers, generic 500 body | `src/config/__tests__/securityHeaders.test.ts` |
| Production session secret, TRUST_PROXY_HOPS validation | `src/config/__tests__/productionSecrets.test.ts` |
| Worker secret | `src/middleware/__tests__/requireWorkerSecret.test.ts` |
| Log redaction | `src/lib/__tests__/logger.test.ts`, `src/middleware/__tests__/requestLogging.test.ts` |
| RLS on every migrated table, views revoked | `scripts/__tests__/migrations-rls.test.mjs` |
