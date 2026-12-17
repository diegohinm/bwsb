# Database schema & migrations

`prisma/schema.prisma` is the **single source of truth** for the bwsb database:
models, relations, indexes and every column name. `prisma/migrations/` is the
only thing that changes the database. The old hand-rolled
`src/scripts/setupDatabase.ts` / `dropDatabase.ts` are gone.

## Conventions

Models are PascalCase and fields camelCase; `@@map` / `@map` point them at the
unchanged snake_case database names. **The database is never renamed** — only the
TypeScript-facing names are idiomatic.

Repositories map rows back to their database column names before returning them,
because those key names are the API contract the frontend reads (see
`src/lib/rows.ts`).

## Everyday workflow

```bash
npm run prisma:status         # is the database up to date?
npm run prisma:migrate:dev    # after editing schema.prisma: create + apply a migration
npm run prisma:migrate:deploy # apply pending migrations (prod)
npm run prisma:generate       # regenerate the client only
npm run db:setup              # alias of prisma:migrate:deploy
npm run db:seed               # prisma db seed → prisma/seed.ts
npm run db:reset              # DESTRUCTIVE, dev only: drop, re-migrate, re-seed
```

`prisma:status`, `prisma:migrate:deploy` and `db:setup` go through
`scripts/prisma-migrate.mjs`, which keeps the CLI inside the connection budget
(1 connection, bounded timeouts; see docs/RELIABILITY.md).

Order matters: **migrate before seed**. The seed writes rows, it does not create
tables.

## Seeding

`prisma/seed.ts` is the one canonical seed (`package.json#prisma.seed`). It has
three tiers:

| Tier | What | When |
|---|---|---|
| Reference data | the 27-symbol ticker catalog | always |
| Default config | the default paper-trading season | always |
| Demo data | fake users, bets, portfolios, social posts, mock quotes | only `SEED_DEMO_DATA=true` |

`SEED_DEMO_DATA` defaults to **false**, and demo content is refused outright
when `NODE_ENV=production` — a stray `true` in a production environment cannot
publish fake bets. Set it in `.env` for local development.

Every write is an upsert on a stable key, or a delete scoped to rows the seed
owns followed by an insert. Running it twice changes no row counts. It never
truncates, never touches real users, sessions, tokens, `worker_runs` or provider
snapshots, and skips any `market_quotes_latest` row that already holds real
(`isMock = false`) provider data.

Demo rows are marked: `provider='mock'`, `source='seed'`, `isMock=true` where the
column exists, and `{"seeded": true, "seedKey": "yolopulse-dev-seed"}` in JSON
metadata columns. Demo cleanup only ever matches that marker.

One caveat: the time-bucketed tables (`ticker_metrics_5m`,
`ticker_trend_classifications`, `signal_scores`, …) key on a timestamp bucket, so
seeding again in a *later* hour adds that hour's bucket rather than replacing the
previous one. That is the intended shape of those tables, not a duplicate.

`npm run db:reset` wipes **every** table, auth tables included, and re-runs the
seed. The previous `db:drop` script deliberately spared `app_users` and friends;
Prisma Migrate has no such carve-out. Never point it at production.

Never run `prisma db push`: it changes the database without recording a
migration, so the two immediately disagree.

## The 0_init baseline

`migrations/0_init/migration.sql` describes the schema as it already existed when
the project moved onto Prisma Migrate. It was **never executed** against the
production database — it was recorded as already applied with:

```bash
npx prisma migrate resolve --applied 0_init
```

It *is* executed in full on a brand-new database (CI, a local copy, a restore),
so it has to reproduce the schema exactly. That includes the PostgreSQL
behaviour Prisma cannot express in `schema.prisma`, appended by hand at the
bottom of the file:

- `CREATE EXTENSION pgcrypto` (every `gen_random_uuid()` default depends on it)
- 18 `CHECK` constraints (Prisma has no check-constraint support)
- the partial unique index `app_users_google_sub_uniq … WHERE google_sub IS NOT NULL`
- `ENABLE ROW LEVEL SECURITY` on every table

**When you add a migration, keep this in mind:** Prisma generates the DDL for
tables, columns and ordinary indexes, but you must hand-add any new check
constraint, partial index, or `ENABLE ROW LEVEL SECURITY` for a new table. RLS
matters: bwsb connects as the service role and bypasses it, but with RLS on and
no permissive policies an anon/authenticated Supabase client reads zero rows.
A table created without it would be world-readable. A view is not covered by
the RLS of the tables it reads (it runs with its owner's rights): revoke it
from `PUBLIC` and from `anon`/`authenticated`, as `20261216100000_community`
does. `scripts/__tests__/migrations-rls.test.mjs` (part of `npm test`) fails
when a migration creates a table or view without this;
`20261217120000_enable_rls_remaining_tables` fixed the ones created before it.

## Raw SQL

There is none in application code. The only direct `pg` usage left is
`src/lib/sessionStore.ts`, because `connect-pg-simple` requires a `pg.Pool` and
issues its own SQL against the `session` table.

## CI integration tests

Two suites, two commands:

| Suite | Command | Files | Needs |
|---|---|---|---|
| Unit | `npm test` | `src/**/__tests__/*.test.ts` | nothing — no database, no credentials, no network |
| Integration | `npm run test:integration` | `src/**/__integration__/*.test.ts` | the dedicated **Supabase test project**, and Docker (a throwaway PostgreSQL, see below) |

The integration suite runs in the `Integration Tests` job of
`.github/workflows/ci.yml`, against a Supabase project that exists only for CI
— **never production**. GitHub maps three repository secrets onto the names the
app already reads:

| Secret | Becomes |
|---|---|
| `TEST_DATABASE_URL` | `DATABASE_URL` |
| `TEST_SUPABASE_URL` | `SUPABASE_URL` |
| `TEST_SUPABASE_SERVICE_ROLE_KEY` | `SUPABASE_SERVICE_ROLE_KEY` |

The job runs `scripts/setup-test-db.sh` (guard → `prisma generate` →
`prisma migrate deploy` → `prisma db seed` → `prisma migrate status`) and then
the suite. The schema comes from `prisma/migrations/` exactly as in production;
CI never runs `migrate dev`, `migrate reset` or `db push`.

**The guard.** Both the setup script and the suite (`src/__integration__/requireTestDatabase.ts`)
refuse to start unless:

- `TEST_DATABASE=true` is set;
- `NODE_ENV` is not `production`;
- `DATABASE_URL`, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set **in the
  environment** — a `.env` file is never consulted for them, because yours points
  at production;
- when `SUPABASE_URL` is `https://<ref>.supabase.co`, `DATABASE_URL` belongs to the
  same project (`postgres.<ref>` pooler user, or `db.<ref>.supabase.co` host).

**Fixtures.** Integration tests create the rows they need under fixed, obviously
synthetic identifiers (`ci_user_001@example.invalid`, `c1000000-…` uuids) and
delete exactly those again — before and after, so a crashed run cannot leave a
leftover that changes the next outcome. Nothing truncates a table or deletes by
pattern. CI runs one integration job at a time (`concurrency: supabase-test-database`).

**Running it locally** — only with the test project's credentials, never production's:

```bash
export TEST_DATABASE=true NODE_ENV=test
export DATABASE_URL='<test project session-pooler URL>'
export SUPABASE_URL='https://<test-ref>.supabase.co'
export SUPABASE_SERVICE_ROLE_KEY='<test project service_role key>'
npm run test:integration:setup   # = bash scripts/setup-test-db.sh
npm run test:integration
```

Use the **Session pooler** connection string for `TEST_DATABASE_URL`: GitHub's
runners have no IPv6, which the direct `db.<ref>.supabase.co` host requires, and
`prisma migrate` needs session mode (the transaction pooler on 6543 breaks it).

The avatar round trip needs a public `avatars` Storage bucket in the test
project, as production has. `setup-test-db.sh` creates it when it is missing
(`scripts/ensure-test-storage.mjs`, the project's Storage API with the TEST
service-role key; an existing bucket is left alone). Without it the test fails.

**Two passes, nothing skipped.** `npm run test:integration` is
`scripts/run-integration-tests.mjs`:

1. every integration file runs against the TEST project, **except**
2. the files that import `requireDisposableDatabase.js`. Their fixtures can
   never be deleted (`experience_events` and `lounge_actions` are append-only:
   a trigger rejects UPDATE/DELETE) or they assume empty tables, so they must
   not touch a shared database: the lounge (`communityLounge.test.ts`), the
   dashboard snapshots (`dashboard.test.ts`) and the private performance
   history (`portfolioHistory.test.ts`). For them the script starts a throwaway
   `postgres:16-alpine` container on `127.0.0.1` (random port and password),
   creates Supabase's `anon`/`authenticated`/`service_role` roles, applies every
   `prisma/migrations/*/migration.sql` in order (psql, one transaction each),
   runs the files with `COMMUNITY_DISPOSABLE=true`, mock providers and no
   Supabase, and removes the container. Without Docker this pass **fails**.

Both passes always run and either one failing fails the command. Outside the
script, those files refuse to start (they fail; they do not skip).
`npm run test:integration -- --only=disposable` runs only the second pass and
needs no TEST credentials; `--only=supabase` runs only the first.
