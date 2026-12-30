# Data infrastructure: Reddit providers, budget, market store, cache

How bwsb gets Reddit and market data into PostgreSQL, and how the API serves it
without calling a provider. Variables: the "Centralized data infrastructure"
section of `.env.example`. Everything defaults to the safe setting: Arctic Shift
only, no paid provider, no deletes, no Databento request outside the session.

## 1. Reddit ingestion

```
syncRedditPosts / syncRedditComments (worker)
  → planStream()          which providers may serve this stream now (redditSourceRouter.ts)
  → runPlannedStream()    probe the preferred provider if due, then serve (streamRunner.ts)
  → runSync()             fetch → canonical dedup → saveSocialItems → cursor + coverage (redditSync.service.ts)
```

**Providers** (`services/reddit/sources/catalog.ts`). The default order is
`arctic_shift → pullpush → fetchlayer → socialtap → scrapecreators`, set by
`REDDIT_PROVIDER_PRIORITY`. Each catalog entry records the documented contract:
endpoints, pagination, billing model and price, rate limits, terms and known
limitations, with links to the docs it came from. Where an entry is incomplete,
it says so.

| Provider | Paid | Posts | Subreddit-wide comments | Thread comments | State |
|---|---|---|---|---|---|
| Arctic Shift | no | yes | yes | yes | live (existing client) |
| PullPush | no | — | — | — | **contract unverified**: docs returned 403; the adapter refuses every call |
| FetchLayer | yes | `POST /community-posts` | `POST /community-comments` (partial: no parent id) | `POST /post` | implemented, **off** |
| SocialTap | yes | `GET /subreddit_posts` | none (not offered) | `GET /comments` | implemented, **off** |
| ScrapeCreators | yes | `GET /v1/reddit/subreddit` | none (not offered) | `GET /v1/reddit/post/comments` | implemented, **off** |
| Mindcase | yes | existing | existing | existing | **never automatic**: needs `MINDCASE_FALLBACK_ENABLED` and `MINDCASE_SPENDING_APPROVED` |

Posts and comments fail over **independently**: each stream has its own plan
and its own circuit.

To enable a provider, all of the following must hold:
- it is listed in the priority;
- its `<P>_ENABLED` flag is true;
- for a paid one, `REDDIT_PAID_PROVIDERS_ENABLED` is true, its key is set and the budget has room;
- its capability for the stream is verified.

`describeRedditSources()` prints the resolved configuration at boot, and says
why each provider is excluded.

### Circuit breaker, failover, failback

State is kept per provider × subreddit × stream on `reddit_ingestion_cursors`
(`circuit_state`, `consecutive_failures`, `consecutive_successes`,
`last_error_code`, `last_error_message`).

- **Failure kinds** (`circuitBreaker.ts`): `server` (5xx), `rate_limit` (429,
  honouring Retry-After), `auth` (401/403), `client`, `timeout`, `network`
  (with the real cause chain), `redirect_loop`, `upstream_validation`,
  `invalid_response`, `invalid_pagination`, `stale_data`,
  `incomplete_coverage`, `credits_exhausted`, `budget_exhausted`,
  `not_configured`, `persistence` or `unknown`. A `persistence` failure (our
  own database) does not count against the provider.
- **Opening.** `REDDIT_PROVIDER_CIRCUIT_THRESHOLD` consecutive failures (3)
  open the circuit.
- **Cooldown.** It starts at `REDDIT_PROVIDER_COOLDOWN_SECONDS` (300 s) and
  doubles on each reopening, up to `REDDIT_PROVIDER_MAX_COOLDOWN_SECONDS`, with
  jitter.
- **Retries.** Paid requests retry at most twice.
- **Probes.** After the cooldown the circuit goes HALF_OPEN. A probe sync of
  one page runs before the cycle is served.
- **Failback.** It happens only after `REDDIT_PROVIDER_RECOVERY_SUCCESSES` (2)
  consecutive probes that are *valid*: data newer than what is stored, or a
  full page while catching up. An empty 200 is not a recovery.
- **Stale data.** A provider that "succeeds" with nothing new for
  `REDDIT_PROVIDER_STALE_AFTER_MINUTES`, while newer data is stored from
  elsewhere, is benched with `stale_data`.

### Checkpoints, coverage, deduplication

- **Checkpoints.** Cursors are independent per provider × subreddit × type
  (and thread for thread mode). A provider never advances another provider's
  cursor.
- **Coverage.** `reddit_coverage_intervals` records which publication-time
  ranges are `complete`, `partial` or `missing`, and which provider and origin
  (`live`, `cold_start`, `recovery`) covered them.
  - A cold start resumes from the newest *complete* coverage, of any provider.
    It no longer resumes from another provider's newest row.
  - A gap beyond the catch-up floor is recorded as `missing` rather than
    skipped silently.
- **Deduplication.** The canonical id is the Reddit id without its `t1_`/`t3_`
  prefix, lowercased.
  - `partitionNew` matches every spelling.
  - The unique expression indexes `social_{posts,comments}_canonical_reddit_id_uniq`
    make a duplicate insert impossible, and `saveSocialItems` skips such a row
    (metric `reddit_duplicate_canonical_skipped_total`).
  - Known items are never overwritten, so an older response cannot replace
    newer data.
- **Removals.** A removed or deleted body returned for a stored item is
  recorded in `deleted_or_changed_content_events`.

### Historical recovery (operator only, never scheduled)

```
npm run reddit:recover -- --type comments --from 2026-12-17T00:00:00Z          # dry run: ranges + estimate
npm run reddit:recover -- --type comments --from … --execute --max-requests 50 # free archive only
npm run reddit:recover -- --resume <job-id> --max-requests 50
```

- **Planning.** Ranges come from the `missing`/uncovered intervals, newest 48 h
  first. Volume is estimated from the last 7 days of stored rows.
- **Execution.** Jobs live in `reddit_recovery_jobs`. Each page is persisted
  before the cursor moves, so a stop at any point resumes cleanly.
- **Paid providers.** They are refused unless `REDDIT_PAID_BACKFILL_ENABLED`
  and their historical contract is verified. None is verified today.
- **Retention floor.** Nothing older than `REDDIT_RETENTION_DAYS` is planned or
  fetched (`retentionFloor()`): it would be stored only for the next retention
  run to delete it. A plan reports `clampedToRetention`; a resumed job moves its
  cursor up to the floor. A recovery therefore cannot bypass retention.

## 2. Paid-provider budget

- **One shared monthly ledger.** `reddit_provider_spend` has one row per
  reservation, settlement, commitment or prepaid purchase. The target is
  `REDDIT_MONTHLY_TARGET_USD` (50) and the hard maximum is
  `REDDIT_MONTHLY_BUDGET_USD` (80). There is an optional per-provider
  `<P>_MONTHLY_CAP_USD`.
- **Reservation before every paid request.** It is atomic: the check and the
  insert happen under `pg_advisory_xact_lock`, so concurrent workers cannot
  pass the limit together. The integration test runs 12 concurrent
  reservations against a $0.01 budget and exactly 5 succeed.
- **Settlement.** After the response the reservation is settled with the units
  the provider reported (FetchLayer `pagesScraped`, SocialTap
  `meta.credits_charged`, ScrapeCreators `credits_charged`), priced at
  `<P>_COST_PER_UNIT_USD` (basis `provider_units`).
- **Failed requests, conservatively** (`gate.fail`):
  - A definite HTTP error answer from a provider whose docs say failures are
    free (FetchLayer, SocialTap) is **released**.
  - A 402 is released, and the credit balance is written down to 0.
  - Everything else is **settled at the reserved maximum**, basis `uncertain`:
    timeouts, network errors, a 200 that did not parse, and any failure at
    ScrapeCreators, whose docs are silent.
- **Levels.** 70% of the maximum is a warning, 90% critical, 100% blocked. A
  block stops every paid request; free providers are unaffected.
- **Billing models.** Per request, page, record or credit, using the
  documented price or `<P>_COST_PER_UNIT_USD`. A subscription is booked once
  per month (`<P>_MONTHLY_COMMITMENT_USD`) and its included units are billed
  at 0 (`<P>_INCLUDED_UNITS`).
- **Prepaid credits.** FetchLayer, SocialTap and ScrapeCreators are
  *credit-funded* (`creditFunded` in the catalog). A request needs a credit as
  well as budget.
  - **Not eligible at all** without `<P>_PREPAID_CREDITS` (or
    `<P>_INCLUDED_UNITS`) and `<P>_PREPAID_CREDITS_AS_OF`, the instant the
    balance was read on the provider dashboard. The blockers are
    `no-prepaid-credits` and `prepaid-credits-unanchored`.
  - **Remaining** = declared − every credit unit (`credit_units`) the ledger
    recorded after `AS_OF`: reserved, settled, uncertain or written down. It is
    persisted, so a worker restart cannot reset it.
  - **Order of use.** Included subscription units are used first, then prepaid
    credits.
  - **Atomic checks.** The credit check and the USD check run in the same
    advisory-locked transaction as the reservation, so concurrent workers cannot
    overdraw either.
  - **Reconciliation.** A provider-reported balance (SocialTap
    `meta.credits_remaining`, ScrapeCreators `credits_remaining`) or a 402
    writes the balance *down* with an `adjustment` row. It never raises it.
  - **Planning.** The router skips an exhausted provider
    (`prepaid-credits-exhausted`) and moves to the next eligible one.
  - **No purchases.** Nothing buys credits or renews a subscription. Turn the
    provider's own auto top-up off in its dashboard.
  - **Visibility.** Balances appear under `reddit.credits` in the health
    endpoint.
  - **Topping up.** Update both variables after buying.
- **Mindcase** is *not* booked in this ledger. It keeps its existing daily
  row and cost guards (`budgetAllowsSpending`), plus the two approval flags.

## 3. Market data (Databento)

- **Only the worker calls Databento.** API requests read PostgreSQL
  (`market_quotes_latest`, `market_candles`, snapshots).
  `MARKET_ON_DEMAND_EXTERNAL_FETCH=false` (default) also stops the option-chain
  route from fetching on demand.
- **Every Databento call is logged** to `market_provider_events`
  (`timeseries.get_range`, ok/error).
- **Schedule.** `refreshMarketQuotes` asks `marketSyncPlan()` what to do:
  - `intraday` during the regular session;
  - one `final_close` after the close, once the 15-minute-delayed final bars
    are due;
  - `publication_catch_up`: EQUS.MINI is published T+1. When the free
    `metadata.get_dataset_range` shows a session newer than a stored symbol in
    scope lacks, one run is allowed outside the session, so that session's close
    is stored that morning rather than at the next open. This covers Friday's
    close and the day before a holiday;
  - `none` otherwise, with 0 provider requests.

  **Publication, as observed (free metadata, 2026-12-30 13:50Z):** the
  `ohlcv-1m` end was 2026-12-30T05:00Z, so the 12-29 session was available on
  D+1. Every condition date from 12-18 to 12-30 was `available`, with
  `last_modified` on D+1. The exact time the end advances was **not observed**.
  The earlier "about 05:07Z" figure is UNVERIFIED. The 15-minute display delay
  (`MARKET_DATA_DELAY_MINUTES`) is a display rule, not dataset availability.
  For EQUS.MINI, availability is the published end.

- **Coverage-based acquisition** (`marketCoverage.ts`, table
  `market_data_coverage`):
  - Each (provider, dataset, schema, interval, canonical symbol) records the
    half-open `[start, end)` ranges bought: `covered`, `empty` (the provider
    answered with no bars, a verified empty range) or `invalidated`. A range
    with no row is unverified-missing.
  - `acquireCoverage()` subtracts coverage from the request and clamps it to the
    published end, floored to a whole bar. It fetches only the missing eligible
    ranges and commits bars and coverage in **one transaction**, so a failed
    write advances nothing. A request for an unpublished range makes no paid
    call; it is retried once the metadata shows it.
  - Concurrent workers serialize per dataset and schema on a `job_leases`
    lock. The holder recomputes the missing ranges after taking it, so an
    overlapping request does not buy twice. Coverage is in PostgreSQL, so a
    restart re-buys nothing.
  - Charts at **5m and 15m are built from the stored 1-minute bars**
    (`aggregateMinuteBars`). Their purchases and gaps use the `1m` coverage key
    (`storageInterval`). Before this, Databento has no 5m/15m schema, so each
    width bought the same `ohlcv-1m` minutes again under its own key.
  - Corrections: `npm run market:coverage -- revisions` (free condition check)
    and `invalidate` (dry run unless `--execute`). An invalidated range is
    bought again once.
- **Close semantics.**
  - Databento `ts_event` is the bar **start**; `start` is inclusive and `end`
    exclusive. A minute with no trades has no bar.
  - The session window ends at the calendar close (16:00 ET, or 13:00 ET on
    early closes; DST from the calendar), so the **15:59 ET bar is the last one
    kept**. On 2026-12-29 SPY had 390 regular bars, one 15:59 bar, one 16:00
    bar and 6 bars in 16:00–20:00 ET. The 12-24 early close had a 12:59 bar
    and a 13:00 bar.
  - `closeBasis = last_regular_1m_bar`: the stored close is the **close of the
    last regular-session 1-minute bar**. That is the last regular-session trade
    seen in EQUS.MINI before 16:00:00 ET. It is **not the official exchange
    closing price**: EQUS.MINI is anonymized and cannot identify the auction
    print. The previous close uses the same basis.
  - The final sync marks a session final only once its last bar time is stored
    (`marketSyncPlan`: newest stored ≥ close − 1 min). It retries for 2 h after
    close + delay, then hands over to `publication_catch_up`.
- **Refresh interval.** `MARKET_DATA_REFRESH_SECONDS` (code default 300,
  `.env.example` 300) paces `refreshMarketQuotes` and `enqueueMarketDataJobs`
  through `config/workerSchedule.ts`. **`render.yaml` sets it to `"60"` for the
  worker, as it did at the baseline.** It was left unchanged because Render
  reads that file. With coverage, a 60 s tick cannot re-buy a covered range;
  the extra ticks cost gate evaluations and free metadata reads. Changing it to
  300 is an operator decision.
- **Symbol tiers** (`rankMarketDemand` in `marketPriority.service.ts`, used by
  `enqueueMarketDataJobs`). When a symbol qualifies for more than one tier, the
  best tier wins.

  | Tier | Symbols | Queue priority |
  |---|---|---|
  | P0 | open bets (active YOLO bets, unresolved banbets) | REALTIME |
  | P1 | top `MARKET_PRIORITY_TRENDING_TOP_N` (20) mentioned | REALTIME |
  | P2 | watchlists and open positions | REALTIME |
  | P3 | benchmarks (SPY, QQQ, DIA, IWM) and Mag 7 | TRENDING |
  | P4 | top `MARKET_PRIORITY_TOP_MENTIONED_N` (100) mentioned | TRENDING |
  | P5 | other symbols mentioned in the last 24 h | ACTIVE |
  | P6 | everything else | BACKGROUND |

  The existing queue does the deduplication and batching.
- **Market Movers.** The cause of the old failures: Databento has no screener
  endpoint, so the movers call failed every time. Movers are now ranked from
  stored quotes over the tracked universe (`storedMovers.service.ts`). The
  response carries `scope: {kind: "tracked_universe", symbols, asOf}`; it is
  not a market-wide screen. While the market is closed, an existing snapshot is
  kept.

## 4. Cache

| Layer | Where | Invalidation |
|---|---|---|
| Provider data | PostgreSQL tables (source of truth) | workers |
| Snapshots | `market_pulse_snapshots`, ticker strip, movers, trending … | the worker that writes them |
| API response cache | `lib/responseCache.ts`: in-process bounded LRU (`RESPONSE_CACHE_MAX_ENTRIES`), TTL `RESPONSE_CACHE_TTL_SECONDS` | `cache_versions`: refresh jobs wrapped in `withCacheBump()`; every API instance polls every 5 s |

- **Misses never call a provider.** An expired or missing entry re-reads
  PostgreSQL.
- **Stampedes are collapsed.** Concurrent misses share one in-flight read.
- **Failures are never cached.**
- **Per-user namespaces** require a user id, so one user's response cannot be
  served to another. No per-user namespace is in use yet. Private routes answer
  `Cache-Control: no-store` (see the E2E isolation sweep in the report).
- **No Redis.**

## 5. Retention

`dataRetention` runs in the worker every `DATA_RETENTION_INTERVAL_HOURS`. It is
a **dry run unless enabled**: it reports eligible rows, preserved rows and
estimated bytes.

- **Reddit** (`REDDIT_RETENTION_ENABLED`): `social_posts` and
  `social_comments` older than `REDDIT_RETENTION_DAYS` (30) by **publication**
  time. It never deletes:
  - records referenced by `wsb_banbets` (bet, post, bot reply, outcome, source
    comment);
  - the banbet bot's own comments;
  - records referenced by `bets` (`reddit_comment_id`, `reddit_post_id`), which
    are prediction evidence.

  The same flag and cutoff clean `reddit_coverage_intervals`:
  - **complete** rows go once their range ended before the cutoff;
  - **missing/partial** rows (known gaps) are kept `COVERAGE_GAP_DAYS` (365)
    longer, because recovery planning needs them.

  There is one row per sync, so without this the table would grow without
  bound. Ticker links (`social_post_tickers`, `social_comment_tickers`) go with
  their row (FK `ON DELETE CASCADE`). Nothing else references the social tables
  by foreign key. YOLO bets, points, XP, championships, portfolios and
  leaderboards hold no social ids. The read-only dry run on 2026-12-30 is in the
  report.
- **Market** (`MARKET_RETENTION_ENABLED`): finished `market_data_jobs` older
  than 14 days, and 1-minute `market_candles` older than 30 days, **except**
  the minutes of any ticker from the entry time of its earliest still-active
  YOLO bet (`OPEN_BET_EVIDENCE`). The resolver reads every bar in a bet's
  window, so deleting the early minutes of a bet longer than 30 days could turn
  a win into a loss.
- **Batching.** Deletes run in batches of `REDDIT_RETENTION_BATCH_SIZE`, at
  most `REDDIT_RETENTION_MAX_BATCHES` per run, oldest first.

## 6. Data Pipeline Health

`GET /api/internal/data-pipeline/health` requires an `x-admin-secret` or an admin
session, through `requireInternalOrAdmin`. The result is shared for 10 s.

- **Per Reddit stream:**
  - the active provider, circuit state and last error code and message;
  - the newest *published* and newest *ingested* time, which are distinct
    fields;
  - coverage end and gap count;
  - static blockers.
- **Market:** the session state, quotes, the movers snapshot, the last quote
  run, and Databento events in the last 24 h.
- **Also:** budget level, the last retention run and cache statistics.
- **Statuses:** `HEALTHY`, `DEGRADED`, `FAILED`, `BLOCKED`, `VALID_EMPTY`
  (market closed, nothing expected) and `UNVERIFIED`.
- **Credentials** are reported only as present or absent.

## 7. Production migration and deployment plan (each step needs approval)

Nothing in this section has been run. No migration was applied, no service was
stopped, nothing was deployed.

### 7.1 Pending migrations (read-only check, 2026-12-30 ~15:30Z)

Production's newest applied migration is `20261216100000_community`.
`prisma migrate deploy` (`npm run db:setup`) would apply three, in this order:

| Migration | What it does | Locks on existing tables | Rows changed |
|---|---|---|---|
| `20261217120000_enable_rls_remaining_tables` | `ENABLE ROW LEVEL SECURITY` on 16 tables; `REVOKE ALL` on the view `championship_bets` from PUBLIC, `anon` and `authenticated` | ACCESS EXCLUSIVE on each of the 16 tables, held until commit (assumed: PostgreSQL's default for this `ALTER TABLE` form; confirm in the PG 17 docs) | 0 |
| `20261230120000_data_infrastructure` | 2 columns with constant defaults on `reddit_ingestion_cursors`, plus one guarded `UPDATE`; 4 new tables with indexes and RLS; 2 unique expression indexes on the canonical Reddit id | ACCESS EXCLUSIVE on `reddit_ingestion_cursors` (no table rewrite: constant defaults). **SHARE** on `social_posts` and `social_comments` while each index builds: writes blocked, reads not | 1 today (the one benched cursor) |
| `20261230160000_market_data_coverage` | 1 new table, 1 index, RLS | none | 0 |

**SQL review.**

- Nothing is dropped, renamed or rewritten.
- Every statement is idempotent: `IF NOT EXISTS`, `ENABLE ROW LEVEL SECURITY`,
  `REVOKE`, or an `UPDATE` guarded by `circuit_state = 'CLOSED'`. So
  re-running after a partial failure is safe.
- `market_data_coverage_range_check` (`end > start`) applies to new rows only.
- `CREATE UNIQUE INDEX` is not `CONCURRENTLY`, because a migration runs as one
  script and `CONCURRENTLY` cannot run inside a transaction block.

**Production state, read-only (`BEGIN READ ONLY`, counts only):**

- PostgreSQL 17.6. The connecting role has `statement_timeout = 1min` and
  `lock_timeout = 0`.
- `social_posts`: 3,107 rows, 6.5 MB with indexes. `social_comments`: 42,245
  rows, 54 MB. Both are unchanged since 12-29: ingestion has stored nothing new.
- No null `reddit_id`. 2,542 comments store a bare id; all the others store
  `t1_`.
- **Canonical duplicates: 0 posts, 0 comments.** No canonical index exists, and
  none of the 5 new tables or 2 new columns exists.
- **RLS is off on all 16 tables of the first migration**, including
  `yolo_bets`, `championship_entries`, `user_calendar_preferences` and
  `virtual_equity_snapshots`. It has been pending since 2026-12-17. Whether the
  `anon` key can reach them was not tested, since that would mean using it
  against production.
- 12 sessions, all idle, no open transaction at the time of the check.
- `market_candles`: **0 rows**.

**Duration.** Not measured in production. The earlier 220 ms came from a local
copy. It does not include production I/O, concurrent transactions or lock
waits. The bound that matters is this:

- With `lock_timeout = 0`, a DDL statement waits for a conflicting lock until
  `statement_timeout` (1 min), assuming the migration session inherits the
  role's setting.
- While it waits, every later request for a conflicting lock on that table
  queues behind it. Worst case: about a minute of blocked reads on one of the
  16 tables, or blocked social writes, after which the migration fails.
- Pausing the worker removes the long writers. The API's own transactions are
  short.
- `lock_timeout` could be set through the connection string
  (`options=-c lock_timeout=5s`), but it is UNVERIFIED that Prisma's schema
  engine forwards it. Setting it on the role would be a production change.

**Atomicity.** Prisma sends each migration file as one script. Whether it
applies as a single transaction is UNVERIFIED for this Prisma version. The
plan treats a failure as possibly partial, which is safe because every
statement is idempotent.

### 7.2 Compatibility

| | old schema (today) | new schema |
|---|---|---|
| **old API** (`521646b`) | current | compatible: new columns have defaults, new tables are unused, and RLS does not apply to the owner role bwsb connects as |
| **old worker** | current | compatible, except one case. An item already stored under the other id form (bare vs `t1_`) violates the new unique index (23505), and that write aborts. LOW while Arctic Shift, which uses one id form, is the only source |
| **new API** | **incompatible**: it reads `market_data_coverage` and `cache_versions` | target |
| **new worker** | **incompatible** | target |

fwsb does not use `supabase-js`: every read goes through bwsb, so RLS cannot
affect the frontend.

This is an additive (expand) sequence. Migrate first, then deploy. The old API
keeps serving throughout. The old worker is stopped before the migration
because it is the only writer that can hit the new indexes.

### 7.3 Sequence

1. **Approvals and window.** Migration, deploy and a worker pause, outside
   the regular session.
2. **Backup.**
   - Confirm the recency of the Supabase backup or PITR.
   - `pg_dump` (schema and data) of `reddit_ingestion_cursors`,
     `social_posts` and `social_comments`, to an encrypted location outside
     every repository.
3. **Pre-checks, read-only**, immediately before (same queries as the check
   above):
   - the 3 migrations are pending;
   - canonical duplicates = 0;
   - no `*_canonical_*` index exists. If one exists, check
     `pg_index.indisvalid`: an invalid leftover would satisfy `IF NOT EXISTS`;
   - no transaction older than a few seconds.
4. **Pause ingestion.** Suspend `bwsb-worker` (Render, operator). Confirm its
   sessions are gone and its `job_leases` have expired.
5. **Migrate.** Run `npm run db:setup` from the operator machine (session
   pooler, `connection_limit=1`, per `scripts/prisma-migrate.mjs`).
6. **Verify the schema.**
   - 3 rows in `_prisma_migrations`, all finished;
   - the 5 tables and 2 columns exist;
   - both canonical indexes are valid;
   - RLS is on for the 16 tables plus the 5 new ones.
7. **Deploy `bwsb-api`, then smoke-test it:**
   - `/health`;
   - `/api/tickers/:t/overview` and `/mentions`: 200 and no
     `unavailable_sections`;
   - the market quote and candle routes: stored data, no provider call;
   - Pulse and the Arena leaderboard;
   - `/api/internal/data-pipeline/health` (admin).
8. **Deploy fwsb** after the API. It treats a missing `unavailable_sections`
   as none (to verify on the preview).
9. **Deploy `bwsb-worker`** with every flag at its default: paid providers
   off, Reddit retention off, market retention off. Decide
   `MARKET_DATA_REFRESH_SECONDS`.
10. **Resume.** Unsuspend the worker. For the first 30 minutes, watch:
    - job runs and skips;
    - `market_provider_events`;
    - new `market_data_coverage` rows;
    - no 23505 and no lease errors;
    - the Reddit circuit states.
11. **Health over 24 h.**
    - The first T+1 catch-up after D+1 05:00Z stores the previous session's
      final bar.
    - The Databento portal shows the bytes.
    - Reddit coverage records the ongoing outage as gaps.

### 7.4 Rollback

- **A migration fails.** Find the cause, run
  `prisma migrate resolve --rolled-back <name>`, fix, and re-run (the SQL is
  idempotent). The worker stays suspended; the old API keeps serving.
  - **23505 while an index builds** means duplicates appeared after the
    pre-check. Do not drop or skip the index. Run the duplicate analysis and
    resolve the rows with a reviewed script (separate approval), then retry.
  - **Lock or statement timeout:** find the blocking session (durations only)
    and retry in a quieter window.
- **The API fails after deploy.** Roll the Render deploy back to the previous
  API commit. It is compatible with the new schema, which stays.
- **The worker fails after deploy.** Suspend it: ingestion pauses, and nothing
  is lost. Fix forward. Rolling back to the old worker is possible, but it
  carries the 23505 case above and the in-process memo that re-bought
  Databento windows.
- **Unique violations from the new worker** mean the dedup path missed a case.
  That is a code bug; fix the writer.
- **Ingestion failure** (provider down): the circuit opens and coverage records
  the gap. Nothing is deleted; recovery comes later.
- **Wrong market coverage:** `npm run market:coverage -- invalidate …` (dry run
  first), never a truncate.
- **Tables and columns:** leave them. They are additive and have RLS, and the
  old code ignores them.

**Why the unique indexes are not dropped as a routine rollback.**

- They are the only database-level guarantee of one row per Reddit item across
  providers and id forms. Without them, provider overlap and retries store the
  same post or comment twice.
- Duplicates double-count ticker mentions, sentiment, Pulse, Trending and
  evidence counts.
- Once duplicates exist, the index cannot be recreated without a separate
  dedup migration.
- Dropping one is a deliberate, approved decision that comes with a dedup plan.

## 8. Verification status (2026-12-30, second round)

Full detail is in `.ai/reports/20261230-data-infrastructure-report.md` (part 3)
and `.ai/reports/20261230-provider-validation-report.md`, outside this
repository. Branch `feat/data-infrastructure` in both repositories, not pushed.

- **Tests:** bwsb `npm test` 1,594/1,594; integration
  `--only=disposable` 28/28; `typecheck` and `eslint .` clean. fwsb: vitest
  749/749, `tsc -p e2e`, and the build passes.
- **Ticker endpoints:** the 500 on `/overview` and `/mentions` (BigInt
  serialization) is fixed and covered by 10 disposable-DB tests on populated
  tables.
- **Databento:** coverage-based acquisition (§3) is covered by 19 unit and
  6 disposable-DB tests: restart, concurrent workers, rollback, gaps, 5m/15m,
  correction.
- **Isolated E2E** (local Postgres, API and Vite; no production credentials):

  | Run | Data | Passed | Failed | Skipped |
  |---|---|---|---|---|
  | baseline (`521646b`/`43dc749`) | demo seed | 93 | 15 | 20 |
  | branch before the E2E fixes | demo seed | 94 | 14 | 20 |
  | branch with E2E fixes, run 1 | synthetic fixtures (`npm run e2e:fixtures`) | 127 | 1 | 0 |
  | same, run 2 | same | 127 | 1 | 0 |
  | same, run 3 (after the last two fixes) | same | **128** | **0** | **0** |

  Runs 1 and 2 each hit one mobile-only race in a test: a sort re-render, and
  a mouse cursor left over the podium. Both are fixed in fwsb, and each fix was
  repeated (12/12 and 8/8).

  The synthetic fixtures are guarded: they need `E2E_FIXTURES=1`, refuse
  `NODE_ENV=production`, and refuse any non-loopback database host. They are
  excluded from the image (`.dockerignore`).
- **Providers:** see the provider report. Every paid provider stays disabled.
  Reddit's terms are unread (BLOCKER for activation).
- **Not exercised end to end:** Reddit worker failover (unit and integration
  tests only) and real Databento billing. The portal must confirm charges
  before any saving is claimed.
