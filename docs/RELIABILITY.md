# Reliability and database

How bwsb behaves when the database, a provider or a deploy gets in the way.
Platforms: Render (`bwsb-api` web service, `bwsb-worker` background worker),
Supabase Postgres, Docker Compose locally.

## Health

| Endpoint | Question | Touches | Use as |
|---|---|---|---|
| `GET /health` | is the process serving HTTP? | nothing | liveness / Render `healthCheckPath` / compose healthcheck |
| `GET /health/ready` | can the API reach its database? | one `SELECT 1`, **3s timeout** enforced in Postgres too (`SET LOCAL statement_timeout`, Prisma `maxWait`/`timeout`), result cached 5s, concurrent probes share one query, and **no new query while a timed-out one has not settled** (at most one pool connection, ever) | deploy smoke test, routing — never a restart probe |
| `GET /health/metrics` | this process's counters | memory | diagnostics — admin-only in production (`x-admin-secret` or an `ADMIN_EMAILS` session), see SECURITY.md |
| `GET /api/ingestion/status` | is the worker alive, is each feed fresh? | `worker_runs` and snapshot timestamps (about a dozen small indexed reads), **result shared for 10s**, concurrent callers share one read | worker health — the worker has no port; admin-only in production like `/health/metrics` |

`/health` and `/health/ready` are mounted **before** the session store and
`optionalAuth` (`healthProbeRouter` in `server.ts`), so a probe carrying a
session cookie never waits on a session lookup in Postgres. `/health/metrics`
stays after them (its `ADMIN_EMAILS` path needs `req.user`).

The API opens its Prisma pool at boot (`connectPrismaAtBoot` in
`lib/prisma.ts`, called before `listen`; it never delays the port and never
rejects; it logs `[prisma] pool connected at boot in <n>ms`). While that first
connection is still being opened, `/health/ready` waits for it, at most 5s,
before its own 3s clock starts. Without this, the first probe after a start
paid the whole TCP + TLS + Postgres auth setup inside the 3s bound and always
answered 503 against a remote database. A probe during boot can therefore take
up to 8s.

`/api/ingestion/status` → `worker`:

- `status`: `ok` · `degraded` (a job is stale, missing, or its last run failed)
  · `down` (no job reported for 15 min) · `unknown` (no run ever recorded);
- `staleJobs`, `failingJobs`, `missingJobs`, `silentForSeconds`;
- per job: latest `status`/`finishedAt`/`errorMessage`, plus `lastSuccessAt`,
  `staleAfterSeconds` and `stale`.
- `missingJobs`: jobs the schedule says should run but that have **never**
  written a `worker_runs` row (listed in `jobs` with `status: "never_ran"`
  and in `staleJobs`). Without this, a job that never ran was simply absent.
  Only judged once the worker has reported at least one run.

A job is **stale** when its last healthy run (`success`,
`success_without_change`, `skipped_market_closed`) is older than
`max(3 × interval, 15 min)` — the rule the ticker strip and Market Pulse
snapshots already use. Every snapshot table is written by one job, so a stale
job means a stale snapshot. Intervals come from `src/config/workerSchedule.ts`,
the same table `src/worker.ts` schedules from. Jobs that are switched off
(`TICKER_CATALOG_ENABLED`, `REDDIT_INGESTION_ENABLED`) or unknown are not judged
(`stale: null`). The dashboard endpoints additionally flag their own snapshots
(`status: "stale"`), and quotes carry `storedAt`/`snapshotAt` so an old quote is
visibly old.

## Database connections — the budget

One Supabase **session-mode pooler** (port 5432) serves everything. In session
mode each client connection holds a server slot while open; the pool size is
**15** on the current plan (Supabase → Database → Connection pooling). Render
keeps the old instance running until the new one is live, so for a short window
**both** instances of **both** services hold connections:

| Process | Prisma `connection_limit` | pg session store | Max |
|---|---|---|---|
| bwsb-api | 3 | 1 | 4 |
| bwsb-worker | 2 | — | 2 |
| one deployment | | | 6 |
| overlapping deploy (old + new of both) | | | 12 |
| reserve: `prisma migrate deploy`/`status` (1) **or** one one-off script / seed (`all`, 3) | | | 3 |
| **total** | | | **15** |

`src/config/databasePool.ts` appends these as Prisma URL parameters per
`SERVICE_ROLE`, **only when `DATABASE_URL` does not already set them** (an
explicit parameter always wins). A unit test fails if the table stops fitting
the pooler.

The Prisma **CLI** does not load that module. `npm run db:setup`,
`prisma:migrate:deploy` and `prisma:status` therefore run
`scripts/prisma-migrate.mjs`, which appends the `migrate` column below to
`DATABASE_URL` the same way (explicit parameters still win) before starting
`prisma migrate`, logs only the effective values, forwards SIGTERM/SIGINT to
the CLI and exits with its code. No package script calls `prisma migrate
deploy|status` directly (`scripts/__tests__/prisma-migrate.test.mjs`, which also
checks the migration fits the reserve).

| Parameter | api | worker | all (dev / scripts) | migrate (CLI) |
|---|---|---|---|---|
| `connection_limit` | 3 | 2 | 3 | 1 (the schema engine uses one connection) |
| `pool_timeout` (wait for a free slot, then P2024) | 10s | 30s | 20s | 20s |
| `connect_timeout` | 10s | 10s | 10s | 10s |
| `socket_timeout` (one query) | 30s | 300s | 300s | 600s (one migration statement) |

Rules:

- **Leave the pool parameters out of `DATABASE_URL`** on Render so each service
  gets its own budget. If the dashboard value carries `connection_limit=3` for
  both services, the worker uses 3 and the overlap needs 14 + reserve.
- Without any `connection_limit` Prisma would open `2 × CPUs + 1`, counted on the
  Render host — more than the whole pooler.
- One `PrismaClient` per process (`src/lib/prisma.ts`; enforced by
  `connectionDiscipline.test.ts`). The session store's `pg` pool is the only other
  pool, capped at 1, with `connectionTimeoutMillis` 10s and `query_timeout` 10s
  (`SESSION_STORE_QUERY_TIMEOUT_MS`) — the pg driver ignores Prisma's URL
  parameters, so these are set in code.
- Session pooler, not direct: `db.<ref>.supabase.co` is IPv6-only (Render and
  GitHub runners are IPv4). The transaction pooler (6543) would need
  `pgbouncer=true` and breaks `prisma migrate`; it is not used.
- A long manual backfill from a Render shell, or a migration with a statement
  longer than 10 minutes, may need a larger `socket_timeout` in that shell's
  `DATABASE_URL`.
- The effective values are logged at boot (`[prisma] pool role=…`), never the URL.

## Graceful shutdown

Both processes handle SIGTERM/SIGINT once (`registerPrismaShutdown`), in order:
stop taking work → let in-flight work finish → close pools → exit 0. A hard
deadline exits 1 if any step hangs, inside the platform's grace period (Render
30s; compose `stop_grace_period`).

| Process | Stop taking work | Drain | Deadline | Grace |
|---|---|---|---|---|
| api | close the HTTP server and WebSockets, stop the discussion source | 10s for in-flight requests, then SSE/WebSocket/keep-alive connections are cut | 15s | compose 20s, Render 30s |
| worker | stop every job timer and the runtime-config refresh | 15s for in-flight jobs | 25s | compose 30s, Render 30s |
| reddit-worker (compose only) | stop the paced loop | in-flight request (≤30s timeout) | 40s | compose 45s |

Work abandoned at the deadline is safe: job writes are idempotent upserts or
append-only snapshots, cursors advance only after a complete write, and job
leases expire on their own.

## Jobs: overlap and idempotency

- **Same process**: a tick that fires while the previous run is still going is
  skipped and recorded (`status: skipped`), never queued.
- **Two worker instances** (a deploy): jobs that call a paid or rate-limited
  provider or advance a shared checkpoint are `exclusive` and hold a row in
  `job_leases` (migration `20261215120000_job_leases`) while they run:
  `refreshMarketQuotes`, `refreshMarketMovers` (Databento), `syncRedditPosts`,
  `syncRedditComments`, `runRedditIngestion` (Mindcase / Arctic Shift),
  `syncWsbBanbets` (Arctic Shift checkpoint). The lease lasts 120s and is
  renewed every 40s while the job runs; a crashed holder frees it within 120s.
  The instance that loses records `skipped` — "Another worker instance is
  running this job".
- **Fails closed**: if the lease cannot be read (database down, migration not
  applied) an exclusive job does not run and records an `error`. Apply the
  migration (`npm run db:setup`) **before** deploying this release.
- **Losing the lease stops the run** (`src/lib/leaseFence.ts`): a run whose
  renewal is refused (expired and taken over), or whose renewals keep failing
  until 20s before the last confirmed expiry, is aborted. From then on its
  provider calls (`assertProviderCallsAllowed`, the Arctic Shift comment client)
  and every Prisma query throw `JobLeaseLostError`, so it can neither pay for a
  request twice nor write rows or move a checkpoint behind the new holder. The
  run is recorded as `error` ("Job lease for … lost"), even if the job caught
  the error itself. The fence holds inside provider retry loops too: every
  provider HTTP client (Reddit `httpClient`, Mindcase social, Databento, Arctic
  Shift comments) re-checks the lease before **each** attempt, passes the lease
  signal to `fetch` (`leaseAwareSignal`, so losing it cancels the request in
  flight) and waits out backoff with `sleepUnderLease`, which ends the moment
  the lease is lost. A retry is never sent after the lease is gone
  (`src/services/__tests__/providerLeaseRetry.test.ts`).
- Not leased, on purpose: `marketDataQueue` claims rows with
  `FOR UPDATE SKIP LOCKED`, `enqueueMarketDataJobs` de-duplicates in SQL, and the
  remaining jobs are database-only derivations writing snapshots or keyed
  upserts — running one twice gives the same result. The legacy Arctic Shift
  paced loop has its own lease in `reddit_worker_state`.

## Outbound calls: timeouts and retries

Retries use exponential backoff with jitter (`src/lib/backoff.ts`) and only for
idempotent requests. After a POST that starts a billable job, a timeout, network
error or 5xx is ambiguous — the job may exist — so it is **not** retried; the
next scheduled run tries again. A 429 is retried for any method (the upstream
refused it). A 4xx is never retried.

| Call | Timeout | Retries |
|---|---|---|
| Databento `timeseries.get_range` (read) | 45s | 1, on 429/5xx/timeout/network |
| Databento metadata / symbology | 45s | none |
| Reddit providers (Mindcase, Arctic Shift) via `providers/reddit/httpClient.ts` | `REDDIT_PROVIDER_TIMEOUT_MS` (30s) | `REDDIT_PROVIDER_MAX_RETRIES`; 5xx/timeout/network for GET only |
| Mindcase social provider | 12s | `MINDCASE_MAX_RETRIES`; 5xx/timeout/network for GET (result polls) only |
| Arctic Shift paced worker | `ARCTIC_SHIFT_REQUEST_TIMEOUT_MS` | none (next 5-minute slot) |
| Arctic Shift banbet comments | `WSB_BANBET_REQUEST_TIMEOUT_MS` | throttles only, linear + jitter |
| Ticker catalog download | `TICKER_CATALOG_REQUEST_TIMEOUT_MS` | none (next daily run) |
| Worker → API runtime config / realtime events | 10s / 5s | none |
| Google / Reddit OAuth (in a user's sign-in request) | 10s | none |
| Supabase Storage (avatar upload/delete, in a user's request) | 15s per request (`SUPABASE_REQUEST_TIMEOUT_MS`, `lib/supabaseAdmin.ts`) | none (an upload is not idempotent) |
| SMTP (verification / reset mail, in a user's request) | connect 10s, greeting 10s, socket idle 20s (`SMTP_TIMEOUTS`) | none (a send is not idempotent) |
| Database | see the pool table above | `withDbRetry` for worker boot steps only (transient codes, backoff + jitter) |
| Session store (`pg`) | wait for a connection 10s, one query 10s | none |

## Provider failures

- Paid providers are only reachable from `SERVICE_ROLE=worker` (or `all` in
  development): `assertProviderCallsAllowed` throws in the API before any
  network call. No API route triggers ingestion.
- A failing job is recorded and retried on its next tick; it never takes the
  worker down, and the previous snapshot stays in place (served as stale).
- Quotas: Mindcase has a database budget ledger (`MINDCASE_MAX_*`), Arctic Shift
  a paced loop and request log, Databento batches symbols per request; the job
  leases keep a deploy from doubling any of them.
