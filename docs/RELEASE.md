# Release, migrations and rollback

How a change reaches production and how to undo it, for the three deployables:

| Deployable | Platform | Defined in | Deployed by |
|---|---|---|---|
| API `bwsb-api` | Render web service | [`render.yaml`](../render.yaml) | `Deploy Production` job, [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) (deploy hook, `ref=<sha>`) |
| Worker `bwsb-worker` | Render background worker | `render.yaml` | same job, same `ref` as the API |
| Frontend `fwsb` | Vercel | `fwsb/vercel.json` | `Deploy Production` job of `fwsb/.github/workflows/ci.yml` (Vercel CLI) |
| Database | Supabase Postgres | [`prisma/migrations/`](../prisma/migrations) | **by hand**, `npm run db:setup`, never by a deploy |

The Docker image ([`Dockerfile`](../Dockerfile), [`compose.yaml`](../compose.yaml),
[DOCKER.md](DOCKER.md)) runs the same build and the same processes locally.
Production does not run it: Render builds the repository with its Node runtime.
How a build gets its version: README, *Versioning*.

## 1. One configuration, three places

These must agree. Change one, change the others in the same commit.

| | Render (`render.yaml`) | Docker (`Dockerfile`, `compose.yaml`) | CI (`ci.yml`) |
|---|---|---|---|
| Node | 22 (`.node-version`) | `node:22-trixie-slim` | `node-version: 22` |
| Install | `npm ci` (`NODE_ENV=production`, so no devDependencies) | `npm ci`, then pruned to runtime packages | `npm ci` |
| Prisma client | `npx prisma generate` | `npm run prisma:generate` | `npm run prisma:generate` |
| Build | `npm run build` (version + `tsc`) | `npm run build` | `npm run build` |
| API | `npm run start` → `node dist/server.js` | `CMD ["node", "dist/server.js"]` | — |
| Worker | `npm run worker` → `node dist/worker.js` | compose `jobs-worker` | — |
| Health check | `healthCheckPath: /health` | `HEALTHCHECK` → `/health` (compose: same probe) | — |
| Roles | `SERVICE_ROLE=api` / `worker` | compose: `api` / `worker` | — |

`npm run prisma:generate` is `prisma generate` on Linux (the wrapper only
matters on Windows), so the Render command is equivalent. `/health` touches
neither the database nor a provider. `GET /health/ready` (`SELECT 1`) is for
humans and smoke tests: a slow database must not fail a deploy or a rollback.

## 2. Release order

1. **Schema first.** If the release adds a migration, it must be *expand-only*
   (section 3) and must be applied to production **before** the code that needs
   it is deployed.
2. **Configuration second.** A new required variable goes into the Render or
   Vercel dashboard before the code that reads it. A production API missing a
   required variable exits at boot; Render then fails the deploy and keeps the
   previous instance serving.
3. **Backend before frontend.** bwsb and fwsb are separate repositories with
   separate pipelines. If the frontend calls a new endpoint, merge bwsb first,
   wait until `GET /version` on the API reports the new commit, then merge fwsb.
4. **Merge to `main`.** CI runs lint, typecheck, unit and integration tests
   (integration applies the migrations to the **test** project), build and
   *Generate Version*, then the **Database Compatibility Check** compares the
   production database with the commit (section 5). Only if it passes does
   *Deploy Production* recheck and call both Render deploy hooks with the same
   `ref`. API and worker always run the same commit.
5. **Verify.** See *After a deploy or rollback* below.

Render keeps the old instance running until the new one is live, so for a short
window the old and the new code run side by side against the same schema
([RELIABILITY.md](RELIABILITY.md), connection budget). That is one more reason
every migration must work with the previous release.

**Timing the migration.** A merge whose migrations production does not have yet
is not deployed: the Database Compatibility Check fails and lists them, and the
running release keeps serving. Either apply the (expand-only) migration to
production right before merging, or merge, apply it (section 3) and re-run the
blocked run's failed jobs (section 5). No approval step is needed for a release
whose schema is already in place.

## 3. Database migrations

Prisma Migrate owns the schema. `prisma/migrations/` is forward-only: there
are no down migrations, and **an applied migration is never edited, renamed or
deleted** (its checksum is recorded in `_prisma_migrations`). Never run
`prisma migrate dev`, `migrate reset` or `db push` against production
([`prisma/README.md`](../prisma/README.md)).

### Rule: every migration is backward-compatible with the running release

The previous release keeps running during the deploy, and it is what a rollback
goes back to. A migration may therefore only *add*: tables, nullable or
defaulted columns, indexes, constraints that the existing data and the old code
already satisfy. Anything else goes through expand/contract.

### Applying a migration to production

From `bwsb/`, with `DATABASE_URL` set to the production **session** pooler
(port 5432; the transaction pooler on 6543 breaks `prisma migrate`). The
connection budget keeps 3 slots free for this, and these scripts run the CLI
through `scripts/prisma-migrate.mjs`, which pins it to 1 connection with bounded
timeouts (docs/RELIABILITY.md) — use them rather than a bare `npx prisma migrate`.

```bash
npm run prisma:status    # check the host it names, and that only the expected migration is pending
# backup: see below
npm run db:setup         # = prisma migrate deploy (pool pinned)
npm run prisma:status    # "Database schema is up to date"
```

### Backups

Before applying any migration, check Supabase → Database → Backups for a
recent scheduled backup or point-in-time recovery (what is available depends
on the plan). If the migration rewrites, moves or deletes data, also take a
logical dump of the tables it touches, immediately before:

```bash
# Plain postgres:// URL (libpq rejects Prisma-only parameters such as connection_limit);
# session pooler or direct connection; pg_dump at least the server's major version.
pg_dump "$PG_URL" --format=custom --no-owner --no-privileges \
  --table=public.<table> --file=<table>-$(date -u +%Y%m%dT%H%M%SZ).dump
```

Keep dumps outside the repository and delete them when no longer needed: they
contain user data.

### Expand / contract for incompatible changes

A rename, type change, new `NOT NULL`, split or drop is spread over separate
releases, each one safe to roll back to the one before:

| Release | Database | Code |
|---|---|---|
| 1. Expand | add the new column/table (nullable or defaulted) | writes old **and** new, reads old |
| 2. Migrate | backfill in batches (idempotent script) | reads new, still writes both |
| 3. Contract | constrain the new column (`NOT NULL`, …); drop the old one | uses new only |

Example: renaming `foo` to `bar` = add `bar` → dual-write and backfill → read
`bar` → drop `foo`. Release 3 ships only after release 2 has run in production
long enough that nobody would roll back past it.

### Irreversible migrations

A migration is irreversible when the old state cannot be rebuilt from the new
one: `DROP TABLE` / `DROP COLUMN`, `TRUNCATE`, destructive `UPDATE` / `DELETE`,
narrowing a type, removing an enum value. Such a migration:

- only appears as the **contract** step, never in the release that introduces
  the replacement;
- starts with a header comment that says so, e.g.
  `-- IRREVERSIBLE: drops reddit_posts.legacy_score (unused since v1.0.40). Backup: <table>-<timestamp>.dump`,
  and the pull request says so too;
- is preceded by a fresh dump of the affected tables (above), whatever the
  scheduled backups are;
- moves the rollback floor: once applied, a code rollback to a release that
  still used the dropped object needs a data restore (section 4, *Database*).

### A failed migration

`prisma migrate deploy` stops at the failing migration, records it as failed
in `_prisma_migrations`, and applies nothing more until it is resolved
(`npm run prisma:status` shows it). Prisma does not wrap a migration in a
transaction for you: assume the statements before the failing one stay
applied.

1. Read the error (`prisma:status`, or the `logs` column of `_prisma_migrations`).
2. Either undo what the migration applied and mark it rolled back, then fix
   it in a new commit and apply again:
   `npx prisma migrate resolve --rolled-back <migration_name>`
3. or finish the remaining statements by hand and mark it applied:
   `npx prisma migrate resolve --applied <migration_name>`

The deployed code is unaffected as long as the migration was expand-only.

## 4. Rollback

Roll back the **code** first; a schema rollback is rarely needed when every
migration is backward-compatible. Pick the last good version from the
`v*` tags or the *Generate Version* job summaries.

| Symptom | Action |
|---|---|
| API errors / wrong responses | roll back API **and** worker to the same commit |
| Worker jobs failing, API fine | roll back API and worker (they share the schema and the internal events contract) |
| Frontend broken, API fine | roll back the frontend only |
| Release needs a rollback on both sides | frontend first, then backend (a new frontend may call endpoints the old API lacks) |
| Data damaged by a migration or a job | stop the worker, then section *Database* |

### API (`bwsb-api`)

- **Fastest:** Render dashboard → `bwsb-api` → *Events* → the last good deploy
  → *Rollback*. It redeploys that deploy's build; the new instance has to pass
  `/health` before it takes traffic.
- **By commit:** GitHub → Actions → the workflow run of the last good commit →
  re-run *Deploy Production*. Both hooks are called again with that run's
  `ref`, so API and worker are rebuilt from the same commit. GitHub only
  re-runs workflow runs from the last 30 days.

A rollback restores code, not configuration: revert a changed environment
variable in the service's *Environment* tab (saving it redeploys).

### Workers (`bwsb-worker`)

Same two options, on `bwsb-worker`. Keep it on the same commit as the API.
On SIGTERM the worker waits up to 15 s for in-flight jobs, and job leases held
by a stopped instance expire within 120 s, so no job runs twice. To stop
ingestion entirely while you investigate, *Suspend* the worker in Render. The
API keeps serving the last snapshots.

### Frontend (`fwsb` on Vercel)

- Vercel → project → *Deployments* → a previous **Production** deployment →
  *Instant Rollback* (or `vercel rollback <deployment-url>`). On the Hobby
  plan only the previous production deployment is eligible.
- After a rollback Vercel stops assigning the production domain to new
  production deployments, so the next CI deploy does **not** go live by itself.
  When the fix is deployed, promote it (`vercel promote <deployment-url>`) or
  *Undo Rollback*.
- `VITE_*` variables are compiled into the bundle: the rolled-back deployment
  uses the values it was built with, including `VITE_API_BASE_URL`.

### Database

In order of preference:

1. **Roll forward.** Write a new migration that repairs the schema or data,
   and apply it like any other. This is the normal path, because there are no
   down migrations.
2. **Restore tables from the pre-migration dump.** For an irreversible
   migration or a bad data change limited to known tables: suspend the worker,
   restore the affected tables from the dump into the live database (e.g.
   `pg_restore --data-only --table=<table>` after re-creating them with a new
   migration), resume the worker.
3. **Restore a Supabase backup / point-in-time recovery.** Last resort: it
   replaces the whole database, loses every write since that point (users,
   sessions, bets), and the project is unavailable while it runs. Suspend the
   worker first.

After a restore to a point before migration *M*, `npm run prisma:status`
lists *M* as pending again. Do not run `db:setup` until `main` is right: either
*M* was fine and can be re-applied, or it must not be, in which case remove it
from `main` with a revert commit first. Prisma applies whatever is in
`prisma/migrations/`. Then deploy the code that matches the schema.

### After a deploy or rollback

- `GET https://<api>/version` reports the expected version and commit;
  `GET /health` is 200; `GET /health/ready` is 200 (`"status":"ready"`).
- Render logs: `[API] Version: …` on the API and `[worker] ready.` on the worker.
- Work is being recorded: `GET /api/ingestion/status` (send `x-admin-secret`)
  shows recent `worker_runs`.
- Frontend: `https://<site>/build-info.json` reports the expected version; the
  browser console shows *YOLOPulse — Application Versions*.
- `npm run prisma:status`: the schema matches what the running commit expects.

## 5. Database Compatibility Check (automatic pre-deploy gate)

Every push to `main` deploys automatically **only if** the production database
already has everything that commit needs. Nothing in CI ever changes the
production schema: no `prisma migrate deploy|dev|reset|resolve`, no `db push`,
no DDL or DML (`scripts/__tests__/ci-deploy-gate.test.mjs` keeps it so).

```
push to main → Lint, Typecheck, Tests, Build, Integration Tests (TEST project), Generate Version
             → Database Compatibility Check ── blocked → nothing deployed, running release untouched
             → Deploy Production: recheck → still main's head? → API hook → Worker hook (ref = this commit)
```

**What it checks** (`scripts/check-production-schema.mjs`, logic in
`src/lib/productionSchemaCheck.ts`), in one `READ ONLY REPEATABLE READ`
transaction as a dedicated role:

1. *Expected schema*: a throwaway `postgres:17-alpine` (production's major) on
   the runner, built from the commit's migration files exactly like
   integration pass 2; its `public` catalog is what the commit expects.
2. *Production*: the role's privileges; `_prisma_migrations`;
   `checkSchemaCompatibility` (the runtime gate's own check: required
   migrations, failed migrations, the tables/columns/indexes the code queries);
   and every relation, column (type, nullability, default), index, constraint,
   function, trigger and extension of step 1, which production must have with
   the same definition. Extra objects in production are fine.
3. *`prisma migrate status`* (Prisma 6.19.3, pinned) with the same credential:
   exit 0 required; only the exit code is used (its output names the host and,
   on auth failure, the user). It is not enough alone: it reports "up to date"
   when production has a migration the commit lacks and when a checksum changed.

**It blocks** (job fails, Deploy Production is skipped, no hook is called) on:
pending migrations; failed/unfinished migrations; a migration recorded in
production but absent from the commit (divergent history); no
`_prisma_migrations`, or one the role cannot read; any missing or different
table, column, index, constraint, function, trigger or extension; Prisma not
reporting "up to date"; a credential that can write, own, or run DDL; a
missing or malformed secret; connection, authentication, TLS or permission
failure; a lock or statement timeout, or the whole check exceeding 5 minutes;
the expected schema not being buildable; any unexpected error. An unknown
result is a block. A checksum that matches no LF/CRLF form of the file is only
a warning: two migrations in production were applied from a checkout with
mixed line endings and can never match a Linux checkout, and the catalog
comparison already covers what a changed migration would have done.

**Required GitHub secrets** (Settings → Secrets and variables → Actions):

| Secret | Scope | Value |
|---|---|---|
| `PRODUCTION_DATABASE_READONLY_URL` | repository | `postgresql://yolopulse_schema_checker.<PROJECT_REF>:<PASSWORD>@aws-0-<region>.pooler.supabase.com:5432/postgres` (session pooler; GitHub runners have no IPv6 for the direct host) |
| `PRODUCTION_DATABASE_CA_CERT` | repository, optional | Supabase → Database settings → SSL certificate (PEM). Without it TLS is used but the certificate is not verified (warning in the summary). If the check then reports `tls_failed`, that certificate does not sign the pooler's chain: remove the secret. |
| `RENDER_API_DEPLOY_HOOK_URL`, `RENDER_WORKER_DEPLOY_HOOK_URL` | `production` environment (unchanged) | Render deploy hooks |

Missing `PRODUCTION_DATABASE_READONLY_URL` blocks every deploy. Never use the
application's `DATABASE_URL` here: the check refuses any role that can write.
(Read-only check of production on 2027-01-01: `PUBLIC` holds no privilege on
schema `public` or its tables and only CONNECT/TEMPORARY on the database, so
the role below inherits nothing more; Supavisor's `pgbouncer.get_auth` exists,
which is what lets a custom role log in through the pooler as
`ROLE.PROJECT_REF` — not yet tried with this role.)

**Minimum database permissions.** Run once on production as `postgres`, with
separate approval (the checker never does it). Generate the password with
`node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`;
it goes only into the secret. `checkerRoleSql()` produces this exact SQL and
the integration test runs it on a real PostgreSQL:

```sql
CREATE ROLE yolopulse_schema_checker WITH LOGIN PASSWORD 'REPLACE_WITH_GENERATED_PASSWORD'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
ALTER ROLE yolopulse_schema_checker SET default_transaction_read_only = on;
ALTER ROLE yolopulse_schema_checker SET statement_timeout = '30s';
ALTER ROLE yolopulse_schema_checker SET idle_in_transaction_session_timeout = '60s';
GRANT CONNECT ON DATABASE postgres TO yolopulse_schema_checker;
GRANT USAGE ON SCHEMA public TO yolopulse_schema_checker;
GRANT SELECT ON TABLE public._prisma_migrations TO yolopulse_schema_checker;
CREATE POLICY yolopulse_schema_checker_read_migration_history ON public._prisma_migrations
  FOR SELECT TO yolopulse_schema_checker USING (true);
```

Why the policy: `0_init` enabled row-level security on every table in
`public`, `_prisma_migrations` included, with no policy, so a non-owner role
reads zero history rows (and `prisma migrate status` then calls every
migration pending). The policy applies to this role only. The catalog
(`pg_catalog`) is readable without table privileges, so nothing else is
granted: the role cannot read application data, write, or create objects.

**Identify pending migrations**: the job summary and the `::error` annotation
of the Database Compatibility Check list them by name. Actions → *YOLOPulse
CI* → *Run workflow* on `main` runs the check without deploying (a manual run
never deploys). Locally, `npm run prisma:status` with the session-pooler URL.

**Re-run a blocked release**: apply the migrations (section 3, with approval
and a backup), then Actions → the **newest** run on `main` → *Re-run failed
jobs*. The check runs again against the schema as it is now, and Deploy
Production rechecks right before the hooks. A run overtaken by a newer push
deploys nothing (its summary says *superseded*); re-run the newest one.

**Two layers.** This gate keeps an incompatible commit from being deployed.
The runtime gate (`src/lib/schemaGate.ts`) protects a process that starts
anyway (a manual deploy, a rollback, a schema changed afterwards): `/health`
and `/health/ready` answer 503 and `/api` answers 503, so Render keeps the
previous instance; the worker schedules nothing, makes no provider request and
exits non-zero. Keep both. A code rollback to an older commit is done in
Render (section 4), not through CI: the pre-deploy gate calls a database that
is ahead of the commit divergent and blocks it, while the runtime gate accepts
it.

**Frontend.** fwsb deploys only after `scripts/check-backend-compatibility.mjs`
confirms the production API is healthy, reports its schema as verified
(`/health/ready` → `checks.schema.status: "compatible"`), runs a compatible
bwsb release (`backend-compatibility.json`: same major, at least the minimum
version) and answers each API contract the frontend needs (fwsb README,
*Production deployment*). It never touches the database.

**Paths that bypass the gate — keep them closed** (not configured by this repository):

- Render *Auto-Deploy* must stay **Off** for `bwsb-api` and `bwsb-worker`;
  deploy hooks work with it off.
- Render Blueprint *Auto Sync*: a pushed `render.yaml` change is applied and
  redeploys the affected services. Set Auto Sync to *No* (manual sync) if the
  services are Blueprint-managed; `render.yaml` declares no `autoDeployTrigger`
  (an existing service keeps its dashboard value).
- Render dashboard *Manual Deploy* and the hook URLs themselves: anyone holding
  a hook URL can deploy. Keep them only in the `production` environment;
  rotate one that was ever stored elsewhere (a local `.env`, a shell script).
- Vercel: *Redeploy*, *Promote to Production*, project deploy hooks, and
  `vercel --prod` from any machine with a token. `vercel.json` turns the Git
  integration off for `main` only; the project's Production Branch must stay
  `main`.
- GitHub: an admin bypassing branch protection, or a new workflow file calling
  a hook (the gate test fails on one).
