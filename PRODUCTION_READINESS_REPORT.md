# YOLOPulse production readiness report

**Status: RELEASE CANDIDATE, awaiting manual approval. Not declared production-ready.**
Nothing here was committed, pushed, tagged or deployed. The decision to release,
and every check in [Manual checks](#8-manual-checks-not-verifiable-locally), is
the owner's.

- Date: 2026-12-17. Readiness loop module 06/06 (FINAL_READINESS), iteration 3.
- Code under review: bwsb `c5aee93` + uncommitted working tree, fwsb `1c56d5f` +
  uncommitted working tree (modules 01-06). `git status` in each repository
  lists exactly what still has to be reviewed and committed.
- Orchestrator state and logs: `%USERPROFILE%\.yolopulse-readiness\EEB6D643E2DCB434\`
  (abbreviated `<state>` below). The orchestrator's validations, not this
  document, are the gate of record.

## 1. Architecture summary

| Deployable | Platform | Entry point | Role |
|---|---|---|---|
| `bwsb-api` | Render web service (Node 22 runtime, `render.yaml`) | `npm run start` → `node dist/server.js` | Express HTTP + discussion WebSocket. Reads database snapshots only; provider calls are blocked (`SERVICE_ROLE=api`). |
| `bwsb-worker` | Render background worker | `npm run worker` → `node dist/worker.js` | Scheduled ingestion (Mindcase, Databento, Arctic Shift) writing snapshots; the only holder of provider keys (`SERVICE_ROLE=worker`). Exclusive jobs take a Postgres lease (`job_leases`). |
| `fwsb` | Vercel (static SPA, CI deploys with the Vercel CLI) | `tsc && vite build` | React frontend; talks to the API only (`VITE_API_BASE_URL`), never to Supabase directly. |
| Database | Supabase Postgres, session pooler (15 slots) | `prisma/migrations/` | Schema owned by Prisma Migrate, applied **by hand** (`npm run db:setup`), never by a deploy. |
| CI | GitHub Actions (`bwsb/.github/workflows/ci.yml`, `fwsb/.github/workflows/ci.yml`) | push to `main` | lint, typecheck, unit, integration (Supabase **TEST** project, plus a throwaway Postgres container for the append-only tests), build, version tag, deploy hooks (API + worker on the same `ref`). |
| Local | Docker (`Dockerfile`, `compose.yaml`) | `docker compose up` | Same build and processes as Render; not used in production. |

Details: [docs/RELEASE.md](docs/RELEASE.md) (configuration matrix, release order,
migrations, rollback), [docs/RELIABILITY.md](docs/RELIABILITY.md) (health,
connection budget, shutdown, leases), [docs/SECURITY.md](docs/SECURITY.md),
[docs/LOGGING.md](docs/LOGGING.md), [docs/DOCKER.md](docs/DOCKER.md).

## 2. What changed (modules 01-06)

| Module | Changed areas |
|---|---|
| 01 Observability | pino JSON logging for API and worker (`lib/logger.ts`, `lib/installLogging.ts`), per-`NODE_ENV` `LOG_LEVEL`, key- and value-level redaction, request IDs and access log (`middleware/requestLogging.ts`; `/health` and `/health/ready` probes not logged), per-run `jobRunId` correlation including lease lines (`withJobRunContext`, `lib/jobRunner.ts`, Arctic Shift worker), `docs/LOGGING.md`. |
| 02 Reliability and database | `/health` (liveness) vs `/health/ready` (bounded `SELECT 1`), per-role Prisma pool budget (`config/databasePool.ts`), session-store pool cap and timeouts, graceful shutdown (`lib/httpShutdown.ts`), job leases + lease fence (`job_leases` migration, `lib/leaseFence.ts`), backoff, worker health with `missingJobs`, fetch/SMTP timeouts, `scripts/prisma-migrate.mjs` (migrations pinned to 1 connection), `docs/RELIABILITY.md`. |
| 03 Security | constant-time secret checks, CORS origin callback, JSON-API CSP and helmet, shared cookie flags, session rotation on login, `TRUST_PROXY_HOPS`, production refusal of a missing/dev `APP_SESSION_SECRET`, auth/admin guards on expensive and demo routes, `/health/metrics` admin-only, more rate limits, 4 KiB WebSocket frames, dependency upgrades (nodemailer 10, zod 4, Prisma config overrides), `docs/SECURITY.md`. |
| 04 Docker and release | multi-stage non-root `Dockerfile`, `.dockerignore`, `compose.yaml` (api + optional workers profile), `.node-version`, `render.yaml` consistency, `docs/RELEASE.md`, `docs/DOCKER.md`, release-config source-scan test, fwsb README rollback section. |
| 05 Functional testing | integration tests (`authFlow`, `virtualPortfolio`, fixtures), unit tests (`errorHandler`: malformed JSON 400 / oversized 413 instead of 500; `password`), fwsb Playwright E2E (pages, navigation, errors, loopback-only guard, contract typecheck), drawer logo closes the mobile drawer, `$transaction` timeout in the community integration test. |
| **06 Final readiness** | RLS on the remaining tables (migration 4), import order in `server.ts`, two-pass `test:integration` (throwaway database for append-only tests, no skips), Prisma pool opened at API boot and waited for by `/health/ready`, console email mode no longer logs tokens; details in section 3. |

Also in this release candidate but **not** produced by the loop: the owner's
community/championship/prediction features (bwsb `3ee24b3`, `d4e6f57`,
`c5aee93`; migrations `20261215150000_championships`,
`20261216100000_community`). They were reviewed here for security and data
integrity only (section 3).

## 3. Final review: findings and resolutions

No BLOCKER or CRITICAL finding. Resolved in module 06 (iteration 3 first,
then 2, then 1):

| Severity | Finding | Resolution |
|---|---|---|
| **HIGH** (reliability; failed required gate in iteration 2) | The API container smoke check got `/health/ready` = **503** (`timed out after 3000ms`). Reproduced 3 of 3 times on fresh containers: the first readiness probe after boot always timed out, and the next one answered 200 in about 1.05 s. Cause: Prisma connects lazily, so the first probe paid the whole connection setup inside its 3 s bound. Measured inside the container against the TEST project (about 260 ms round trip): cold connect about 2.5 s, readiness transaction about 1.7 s right after it, about 4.1 s when it has to connect first. Iteration 1 passed only on a faster network moment. | `lib/prisma.ts` `connectPrismaAtBoot()`: the API (`server.ts`, before `listen`) opens the pool at boot, fire-and-forget. It never delays the port and never rejects (a failure is logged; the next query reconnects). It logs `[prisma] pool connected at boot in <n>ms`. `/health/ready` (`createReadinessHandler`) waits for that boot attempt while it is pending (at most `startupWaitMs` = 5 s), then starts its own unchanged 3 s bound. The `SET LOCAL statement_timeout`, `maxWait`, transaction timeout, single in-flight query and 5 s cache are untouched. Worst case during boot: 8 s. Afterwards the wait is skipped. Tests: `routes/__tests__/health.test.ts` (waits for the boot connect, with a control that still times out; the wait is bounded) and `lib/__tests__/prismaLifecycle.test.ts` (one attempt, pending only until settled, never rejects). Verified on the rebuilt image with the orchestrator's flags: the first `/health/ready` was **200 on 4 of 4** fresh containers (check latency 1637–1796 ms). |
| MEDIUM (01 invariant "tokens are never logged"; raised by the iteration-1 and iteration-2 reviews) | Console email mode (`DEV_EMAIL_MODE`) printed the verification and reset emails verbatim, including their one-time `?token=` links. The API's pino bridge redacts `token=` values, but the integration runner does not install it, so live TEST-project tokens reached the integration log. | `services/email/email.service.ts` now prints `redactText(mail.text)` (`token=[REDACTED]`) plus a pointer to the dev outbox. The full link exists only in the in-memory dev outbox (`GET /auth/dev/last-email`, 404 in production or with SMTP), which `authFlow.test.ts` and the E2E helpers already read. Test: `services/email/__tests__/consoleModeLogging.test.ts` (no token in any console output, link intact in the outbox, for both mails). Docs: README, `.env.example`, comments in `devOutbox.ts` and `auth.routes.ts`. |
| **HIGH** (test coverage of security and data-integrity flows; raised by the iteration-1 review) | `test:integration` passed with **4 skipped** tests: lounge authorization/moderation, dashboard persistence, private performance-history ownership (all three gated on `COMMUNITY_DISPOSABLE` + a `127.0.0.1` database, which the gate never provided) and the avatar Storage round trip (the TEST project had no `avatars` bucket). The first three write append-only rows (`experience_events`, `lounge_actions` reject UPDATE/DELETE by trigger) or assume empty tables, so they cannot run on the shared TEST project. | `npm run test:integration` is now `scripts/run-integration-tests.mjs`, two passes: (1) the TEST project, as before; (2) the files that import the new guard `src/__integration__/requireDisposableDatabase.ts`, against a throwaway `postgres:16-alpine` container on 127.0.0.1 that the script starts, migrates with every `prisma/migrations/*/migration.sql` (psql, one transaction each, with Supabase's `anon`/`authenticated`/`service_role` roles), runs with mock providers and no Supabase, and removes. No Docker = pass 2 **fails**. `setup-test-db.sh` now creates the public `avatars` bucket in the TEST project when missing (`scripts/ensure-test-storage.mjs`, project Storage API). The 4 `t.skip` calls became failures: a file-level guard for the three DB tests, an assertion for the bucket. The lounge test moved to `communityLounge.test.ts` so the rolled-back reconciliation test stays on the TEST project. Unit tests: `scripts/__tests__/integration-runner.test.mjs` (pass split, **no `skip`/`todo` in any integration file**, pass-2 environment passes both guards and has no TEST/paid credentials, bucket provisioning against a stub) and new cases in `testDatabaseGuard.test.ts`. Docs: prisma/README.md, ci.yml comments, `.env.example`. |
| **HIGH** (security, data integrity) | 16 tables created by migrations after `0_init` never had Row Level Security, contrary to the repo's own rule (prisma/README.md): `reddit_worker_state`, `reddit_ingestion_cursors`, `earnings_events`, `user_calendar_preferences`, `virtual_equity_snapshots`, `social_post_tickers`, `social_comment_tickers`, `ticker_aliases`, `ticker_activity`, `ticker_activity_authors`, `market_data_jobs`, `market_candles`, `mindcase_usage_events`, `yolo_bets`, `championships`, `championship_entries`. The view `championship_bets` (which exposes `yolo_bets` rows) was not revoked. With Supabase's default grants, anyone holding the project's anon key could read user rows and **write** through the Data API. Reproduced on a throwaway local Postgres with Supabase-style `anon` grants: as `anon`, an `INSERT` of an `approved=true, funded=true` championship succeeded. | New additive migration `prisma/migrations/20261217120000_enable_rls_remaining_tables` (ENABLE RLS on the 16 tables; `REVOKE ALL` on `championship_bets` from `PUBLIC`/`anon`/`authenticated`). The same throwaway check after the fix showed 0 of 110 public tables without RLS, `anon` denied on the view and on inserts, and owner writes unaffected. Guard test `scripts/__tests__/migrations-rls.test.mjs` (in `npm test`) fails for any table/view a migration leaves open; without the migration it failed on exactly these 17 objects. Docs: prisma/README.md, docs/SECURITY.md. |
| LOW (regression of a 01/02 invariant) | `src/server.ts` imported the community router **before** `config/requireConnectionEnv.js` and `lib/installLogging.js`, which must be the first two imports. Prisma, env and their dependencies loaded ahead of the fail-fast check and the JSON console bridge. | Import moved below them. New source test in `src/lib/__tests__/connectionDiscipline.test.ts` pins the order for `server.ts` and `worker.ts`. Verified in the built image: missing `DATABASE_URL` and missing production `APP_SESSION_SECRET` each fail with one clear line (exit 1). |
| LOW (docs) | Undocumented variables: `ELITE_LOUNGE_ENABLED`, `ELITE_REVIEWED`, `ELITE_MODERATORS`, `COMMUNITY_DISPOSABLE` (bwsb), `VITE_X_URL`, `VITE_REDDIT_URL` (fwsb). docs/SECURITY.md claimed that a frontend test enforced the `VITE_*` list, but no such test exists. | Names added (commented, no values) to `bwsb/.env.example` and `fwsb/.env.example`; SECURITY.md corrected. |

Reviewed without finding a blocking issue: access control and ownership,
CORS/cookies/CSP, session rotation, rate limits, the community routes (raw SQL
is parameterised `Prisma.sql` throughout; writes are authenticated and
rate-limited; the lounge is off unless three flags are set), trigger functions
(all `RETURNS trigger`, so not callable through the Data API), health and
shutdown paths, pool budget versus the migration reserve, lease fencing, Docker
and Render configuration agreement, CI secrets handling, and the loopback-only
E2E guard. Everything else found is recorded in section 10.

## 4. Evidence

Gate of record = the orchestrator's `gates.json` / `review.json` per module.
Each line below cites a file that exists. Results are copied from it, not
summarised from memory.

| What | Result recorded | Log |
|---|---|---|
| 01 Observability: typecheck, lint, test, build | PASS ×4; Codex PASS | `<state>\runs\20261217-084201-70179b\01\iteration-2\gates.json`, `review.json` |
| 02 Reliability: npm ci, prisma:generate, typecheck, lint, test, build | PASS ×6; Codex PASS | `<state>\runs\20261217-084201-70179b\02\iteration-2\gates.json` |
| 03 Security: fwsb test, fwsb build, **bwsb npm audit, fwsb npm audit** (bwsb gates cached from 02) | PASS; Codex PASS | `<state>\runs\20261217-084201-70179b\03\iteration-1\gates.json` |
| 04 Docker/release: **docker compose config, docker build, Trivy** (`--severity HIGH,CRITICAL --ignore-unfixed --exit-code 1`) | PASS ×3; Codex PASS | `<state>\runs\20261217-100123-4127da\04\iteration-1\gates.json`, `review.json` |
| 05 Functional: typecheck, lint, test (1318/1318), build, fwsb test (720 vitest), fwsb build, docker build, **test:integration:setup, test:integration** (50: 46 pass, 4 skipped, 0 fail), **api container start + smoke** (`/health`, `/health/ready`, `/version` = 200), **fwsb test:e2e** (118 passed) | all PASS; Codex PASS | `<state>\runs\20261217-102955-1f9e76\05\iteration-2\gates.json`, `validations\*.log` |
| 06 Final, iteration 1 (all validations from scratch, no cache) | 16/16 gates PASS: bwsb typecheck, lint, test (1355/1355), build; fwsb test (720/720), build; both npm audits; compose config; docker build; Trivy; test:integration:setup (applied `20261217120000_enable_rls_remaining_tables` to the TEST project); **test:integration (50: 46 pass, 4 skipped, 0 fail)**; api container start + smoke; fwsb test:e2e (118 passed). **Codex FAIL** because of the 4 skips (resolved above). | `<state>\runs\20261217-102955-1f9e76\06\iteration-1\gates.json`, `review.json`, `validations\*.log` |
| 06 Final, iteration 2 | 16 PASS, 1 FAIL, 1 SKIPPED: bwsb npm ci, prisma:generate, typecheck, lint, test (1372/1372, 0 skipped), build; fwsb test (720/720), build; both npm audits (0 vulnerabilities); compose config; docker build; Trivy; test:integration:setup; **test:integration (pass 1: 47/47 on the TEST project; pass 2: 3/3 on the throwaway database; 0 skipped)**; api container start. **api container smoke FAIL** (`/health/ready` 503, resolved above). **fwsb test:e2e SKIPPED** because the smoke check failed. Codex FAIL for the same reasons plus the console-mode token logging (resolved above). | `<state>\runs\20261217-102955-1f9e76\06\iteration-2\gates.json`, `review.json`, `validations\*.log` |
| **06 Final, iteration 3** | **pending**: written by the orchestrator after this iteration. | `<state>\runs\20261217-102955-1f9e76\06\iteration-3\gates.json` |

Implementer pre-checks for module 06 iteration 3, run on the final working
tree on 2026-12-17. These are **not** the gate of record and their logs are
temporary:

- bwsb: typecheck 0, lint 0, `npm test` 0 (1378/1378, 0 skipped = 1372 + 2
  readiness + 2 boot-connect + 2 console-mode cases), build 0.
- Old image (iteration 2 code), 3 fresh containers started with the
  orchestrator's flags: first `/health/ready` **503** each time (3.01 s),
  second 200. New image (`docker build` 0), 4 fresh containers: first
  `/health/ready` **200** each time.
- `fwsb npm run test:e2e` against the new image (container on
  `127.0.0.1:18091` with the orchestrator's flags, TEST DB, Vite on
  `localhost:5173`): **118 passed, 0 failed, 0 flaky, 0 skipped**, exit 0
  (15.9 min, desktop + mobile). That container's log afterwards: 8 `token=`
  occurrences, all `token=[REDACTED]`; no "unhandled rejection";
  `[prisma] pool connected at boot in 2669ms`.
- Not run by the implementer: `test:integration:setup` and pass 1 of
  `test:integration` (TEST project); the orchestrator runs them.
  `authFlow.test.ts` reads links from the dev outbox, which is unchanged.

Implementer pre-checks for module 06 iteration 2 (same caveats):

- bwsb: typecheck 0, lint 0, `npm test` 0 (1372/1372 = 1355 + 13 runner/bucket
  + 4 disposable-guard cases), build 0.
- `npm run test:integration -- --only=disposable` 0: 34 migrations applied to a
  throwaway `postgres:16-alpine` container, then lounge, dashboard and
  performance-history tests **3/3 pass, 0 skipped**; container removed
  afterwards (none left with the `yolopulse.integration=disposable` label).
- The same pass with Docker missing from `PATH` exits 1 ("pass 2 could not
  run"), and a disposable file run directly against a non-local URL fails on
  the guard before touching any database (fake URL, no connection).
- Pass 1 wiring checked without credentials: 8 files started, each refused by
  `requireTestDatabase.ts` (`TEST_DATABASE=true is not set`).
- **Not run by the implementer** (the orchestrator runs them): the bucket
  creation, pass 1 against the TEST project, `test:integration:setup`,
  `test:e2e`. Nothing outside bwsb's test tooling changed in iteration 2, so
  the iteration-1 results for fwsb, audits, Docker and Trivy still describe
  the code; the orchestrator re-runs them all.

Iteration 1 pre-checks (same caveats):

- bwsb: typecheck 0, lint 0, `npm test` 0 (1355/1355 = 1318 + 35 RLS + 2
  import-order), build 0, `npm audit --omit=dev` 0.
- fwsb: `npm test` 0 (720 vitest + 27 script tests), build 0,
  `npm audit --omit=dev` 0. The only fwsb change after this run was the
  comment-only `.env.example` edit.
- `docker compose config --quiet` 0. `docker build` 0. Trivy 0 (no fixable
  HIGH/CRITICAL; its DB download first failed on `mirror.gcr.io`, then
  succeeded from `ghcr.io`).
- Built image on `127.0.0.1:18091`, run with the orchestrator's flags (read-only,
  `cap-drop ALL`, mock providers, TEST DB): `/health` 200, `/health/ready`
  200, `/version` 200, malformed JSON body 400.
- Full migration chain + new migration applied to a **throwaway local**
  `postgres:16-alpine` container with `psql` (no project database touched),
  then removed.
- **Not run by the implementer**: `test:integration:setup` (it runs
  `prisma migrate deploy` and a seed, forbidden to the implementer),
  `test:integration` and `test:e2e`. The orchestrator runs them. The new
  migration will be applied to the TEST project by `test:integration:setup`
  there.

## 5. Required environment variables (names only)

Values live in the Render / Vercel / GitHub dashboards. Templates:
`bwsb/.env.example`, `bwsb/.env.docker.example`, `fwsb/.env.example`.

**bwsb-api (Render web service)**

| Required | Notes |
|---|---|
| `NODE_ENV`, `SERVICE_ROLE` | `production`, `api` (set in render.yaml) |
| `DATABASE_URL` | Supabase **session** pooler (:5432), without pool parameters (the code sizes the pool) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | boot refuses without them |
| `APP_SESSION_SECRET` | production refuses missing/dev value (render.yaml `generateValue`) |
| `FRONTEND_ORIGIN` (alias `FRONTEND_URL`) | the only CORS origin; defaults to localhost |
| `BACKEND_URL` | public API URL (OAuth redirects, links) |
| `WORKER_INTERNAL_SECRET` | same value as the worker; internal endpoints answer 503 without it |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | email verification / password reset (not listed in render.yaml; dashboard only) |
| `ADMIN_SECRET` and/or `ADMIN_EMAILS` | operator endpoints fail closed without them (needed for the `/api/ingestion/status` smoke check) |
| `ENABLE_EXTENDED_HOURS` | must match the worker and `VITE_ENABLE_EXTENDED_HOURS` |

Optional: `PORT` (Render sets it), `TRUST_PROXY_HOPS` (default 1 in
production), `LOG_LEVEL` (default `info`), `REDDIT_ACTIVE_COMMUNITIES`,
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`,
`REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_REDIRECT_URI`,
`REDDIT_USER_AGENT`, `REDDIT_VERIFICATION_USERNAME`, `ELITE_LOUNGE_ENABLED`,
`ELITE_REVIEWED`, `ELITE_MODERATORS` (leave unset until docs/COMMUNITY.md
review), `VERSION_GITHUB_TOKEN` (only if the repository becomes private).
Never on the API: `MINDCASE_*`, `DATABENTO_*`.

**bwsb-worker (Render background worker)**: `NODE_ENV`, `SERVICE_ROLE`
(`worker`), `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
`WORKER_INTERNAL_SECRET`, `API_INTERNAL_URL`, `MINDCASE_API_KEY`,
`DATABENTO_API_KEY`, plus the non-secret provider/schedule settings already
in render.yaml (`SOCIAL_DATA_PROVIDER`, `MARKET_DATA_*`, `REDDIT_*`,
`ARCTIC_SHIFT_*`, `MINDCASE_*`, `DATABENTO_DATASET`,
`DATABENTO_OVERNIGHT_DATASET`, `ENABLE_EXTENDED_HOURS`, …).
`APP_SESSION_SECRET` is not needed.

**fwsb (Vercel, Production environment)**: `VITE_API_BASE_URL` (required; CI
refuses to deploy without it), `VITE_ENABLE_EXTENDED_HOURS`; optional
`VITE_X_URL`, `VITE_REDDIT_URL`. All are compiled into the public bundle.

**GitHub Actions secrets**: bwsb: `TEST_DATABASE_URL`, `TEST_SUPABASE_URL`,
`TEST_SUPABASE_SERVICE_ROLE_KEY`, `RENDER_API_DEPLOY_HOOK_URL`,
`RENDER_WORKER_DEPLOY_HOOK_URL`. fwsb: `VERCEL_TOKEN`, `VERCEL_ORG_ID`,
`VERCEL_PROJECT_ID`.

## 6. Migrations: order and backups

Migrations in this candidate that production may not have yet (confirm with
`npm run prisma:status`; production state cannot be verified from here):

| # | Migration | Effect | Notes |
|---|---|---|---|
| 1 | `20261215120000_job_leases` | new table `job_leases` + RLS | required by the worker's exclusive jobs |
| 2 | `20261215150000_championships` | new tables `championships`, `championship_entries`, view `championship_bets`, trigger | additive |
| 3 | `20261216100000_community` | new community tables, view `championship_ranks`, **backfill** `INSERT INTO community_profiles SELECT id FROM app_users`, **triggers on existing tables** (`app_users` AFTER INSERT, `yolo_bets` AFTER INSERT/UPDATE, `championships`), `ALTER TABLE championships ADD COLUMN approved_at` (nullable), two **non-concurrent** indexes on `yolo_bets` | additive, but writes data and briefly locks `yolo_bets` for writes during the index builds |
| 4 | `20261217120000_enable_rls_remaining_tables` | RLS on 16 tables, revoke on `championship_bets` | metadata only; each `ALTER TABLE` takes a brief ACCESS EXCLUSIVE lock |

Procedure (docs/RELEASE.md §3):

1. Pick a low-traffic window (migration 3 locks `yolo_bets` writes while it
   builds its indexes, and migration 4 queues behind long-running queries).
2. Backups: confirm a recent Supabase scheduled backup / PITR is available.
   Migration 3 writes rows, so take a logical dump of `app_users` and
   `yolo_bets` immediately before (`pg_dump --format=custom --table=...`,
   docs/RELEASE.md, *Backups*). Keep dumps outside the repository.
3. From `bwsb/`, with `DATABASE_URL` = production session pooler:
   `npm run prisma:status` (check the host and that only 1-4 are pending) →
   `npm run db:setup` → `npm run prisma:status` ("Database schema is up to
   date").
4. Then deploy backend (API + worker, same commit), wait for `/version` to
   report it, then the frontend.

All four are backward-compatible with the running release (expand-only), so
they can be applied before the code. Migration 4 relies on bwsb connecting as
the tables' owner, which bypasses RLS. The 79 `0_init` tables (including
`app_users`) already have RLS on and the app works, which supports this.
Confirm it in production right after applying (section 9). If a query
unexpectedly returns no rows, roll forward with a migration that runs
`ALTER TABLE <t> DISABLE ROW LEVEL SECURITY` for the affected table.

## 7. Rollback

Full procedure: docs/RELEASE.md §4. Summary:

- **API / worker**: Render → service → *Events* → last good deploy →
  *Rollback*, or re-run *Deploy Production* of the last good commit. Keep API
  and worker on the same commit. Configuration is not rolled back: revert
  changed variables by hand.
- **Frontend**: Vercel *Instant Rollback*. Afterwards promote or *Undo
  Rollback* explicitly, because new production deployments no longer go live
  on their own. Roll back the frontend before the backend when both need it.
- **Database**: forward-only. Roll forward with a repair migration. Restore
  tables from the pre-migration dump for data damage. Supabase PITR is the
  last resort: suspend the worker first, and it loses every write since that
  point. The community triggers stay installed after a code rollback. That is
  harmless: they only maintain `community_profiles`.
- To stop ingestion while investigating: *Suspend* `bwsb-worker`. The API
  keeps serving the last snapshots. Leases held by a stopped instance expire
  within 120 s.

## 8. Manual checks (not verifiable locally)

The loop cannot see live platforms or production data. Before approving:

1. **Diff review and commit**: review `git status`/`git diff` in bwsb and fwsb,
   including the uncommitted 01/05/06 work, and commit it yourself.
2. **Render**: both services exist as in `render.yaml` (`healthCheckPath:
   /health`, start commands, `SERVICE_ROLE`), Node 22, every required variable
   from section 5 is set (SMTP and `ADMIN_SECRET`/`ADMIN_EMAILS` are not in
   render.yaml), `WORKER_INTERNAL_SECRET` is identical on both, and the
   instance count is 1 per service (rate limits are in-memory per process).
   Check the proxy hop count matches `TRUST_PROXY_HOPS` (default 1).
3. **Vercel**: `VITE_API_BASE_URL` (not marked Sensitive) and
   `VITE_ENABLE_EXTENDED_HOURS` set for Production. Git deployments for `main`
   stay disabled (CI deploys).
4. **Cookies / domains**: the session cookie is `SameSite=Lax` (unchanged by
   the loop). Login only works if the frontend and API are the **same site**
   (e.g. `app.example.com` + `api.example.com`). Two different `*.vercel.app` /
   `*.onrender.com` hosts are cross-site. Confirm with a real login after
   deploy. `FRONTEND_ORIGIN` must equal the exact frontend origin.
5. **Supabase**: session-pooler size is still 15 (the connection budget
   assumes it). Backups/PITR are available on the plan. After migration 4,
   *Advisors → Security* shows no "RLS disabled in public" finding, and check
   whether the Data API is needed at all (the app does not use it).
6. **Production data**: `prisma:status` shows which migrations are pending.
   The migration 3 backfill and indexes have not been timed against production
   table sizes.
7. **GitHub**: the `production` environment requires a reviewer (so the
   migration can land between CI and deploy). All secrets in section 5 exist.
8. **Supabase TEST project / CI**: `test:integration:setup` now creates a
   public `avatars` bucket there if it is missing (once). `test:integration`
   now needs Docker (pass 2), which GitHub's `ubuntu-latest` provides; the CI
   integration job has not run with this change yet.
9. **Provider accounts** (Mindcase, Databento, SMTP): keys valid, budgets and
   caps (`MINDCASE_MAX_*`) acceptable. No provider was called by the loop.
10. **Render runtime OS**: Trivy scanned the Docker image. Production runs on
   Render's native Node runtime, whose OS layer the loop cannot scan.

## 9. Post-deploy smoke checks

1. `GET https://<api>/version` → expected version and commit.
   `GET /health` → 200. `GET /health/ready` → 200 `"status":"ready"`.
2. Render logs: API `[API] Version: …`, `[prisma] pool role=api
   connection_limit=3 …`, `[prisma] pool connected at boot in <n>ms` (not
   `boot connection failed`), and no "unhandled rejection". Worker
   `[worker] ready.` and pool `role=worker connection_limit=2`.
3. `GET /api/ingestion/status` with `x-admin-secret` (or as an `ADMIN_EMAILS`
   user): worker `status` `ok`, no `failingJobs`, and `missingJobs` empty after
   one full schedule cycle.
4. Frontend: `https://<site>/build-info.json` has the expected version. Pages
   load (dashboard, pulse, tickers, arena, community). Sign in with email and
   confirm the cookie is set and `/auth/me` returns the user. Sign out.
5. RLS (migration 4): the public boards still render rows (arena bets,
   calendar, market candles). A signed-in user still sees their calendar
   preferences and portfolio history. An anon-key request to
   `/rest/v1/yolo_bets` returns `[]` or is denied.
6. Discussion WebSocket connects (`/ws/discussion`) and receives updates.
7. `npm run prisma:status` → up to date.

## 10. Remaining debt (MEDIUM / LOW, accepted for this candidate)

| Sev. | Item | Suggested follow-up |
|---|---|---|
| MEDIUM | fwsb on Vercel sends no security headers of its own (no CSP, `X-Frame-Options`/`frame-ancestors`, `Referrer-Policy`); the API's headers do not cover the SPA. Clickjacking/defence-in-depth gap. | Add a `headers` block to `fwsb/vercel.json` and test it in a preview deploy. |
| MEDIUM | Rate limits and the readiness cache are per-process, in memory. A second API instance or a restart resets them. | Keep 1 API instance. Use a shared store only if scaling out. |
| MEDIUM | `GET /api/community/lounge/events` (SSE) runs two or three queries per connection every 4 s against a 3-connection API pool. It is gated off by `ELITE_*` flags. | Load-test before enabling the lounge. Consider a shared change stamp. |
| MEDIUM | Migration 3's triggers add a write to `community_profiles` for every `yolo_bets` insert/status change, and a row per signup in the same transaction. A trigger error would fail bet settlement or signup. | Watch settlement and signup errors after release. Covered by the integration suite (TEST project, plus pass 2 on a throwaway database), not by production-sized data. |
| LOW | `/health/ready` costs four round trips (BEGIN, `set_config`, `SELECT 1`, COMMIT): about 1 s at the 260 ms round trip from this machine to the TEST project. The local container smoke has about 1.2 s of margin under the 3 s bound. On Render, in the same region as Supabase, it is a few ms. | If the local smoke flakes again, run it against a closer test database. Do not loosen the bound. |
| LOW | During boot `/health/ready` can take up to 8 s (boot-connect wait at most 5 s, plus the 3 s check). It is not Render's health check (`/health` is). | None needed. Probe clients should allow 10 s, as the orchestrator does. |
| LOW | The throwaway database in `test:integration` pass 2 is plain `postgres:16-alpine` with Supabase's API roles recreated, not Supabase's own Postgres build or version. | Fine for these tests (no Supabase-only extension is used); revisit if a migration starts needing one. |
| LOW | Render starts the API through nested `npm run` (`start` → `start:api`). Graceful shutdown depends on npm forwarding SIGTERM. | Consider `startCommand: node dist/server.js` (and the worker equivalent) after confirming shutdown logs on Render. |
| LOW | Migration 3 builds two indexes on `yolo_bets` without `CONCURRENTLY`. | Fine for current sizes. Use `CONCURRENTLY` (in its own migration) for large tables. |
| LOW | `rddt/render.yaml` (outside both repositories) is a stale, diverging copy of `bwsb/render.yaml`. | Delete it or mark it obsolete; `bwsb/render.yaml` is authoritative. |
| LOW | Trivy's DB download can fail on `mirror.gcr.io` (it fell back to `ghcr.io` here). | Pin `--db-repository ghcr.io/aquasecurity/trivy-db` if it recurs in CI. |
| LOW | fwsb development-only audit findings (vitest toolchain) need a vitest major (docs/SECURITY.md). Never shipped. | Upgrade vitest separately. |
| LOW | `fwsb` `PulsePage.test.tsx` "selects every community by default" has flaked under full-suite load (passes alone). | Stabilise the wait. |
