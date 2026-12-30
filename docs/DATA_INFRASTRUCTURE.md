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
  - `publication_catch_up`: EQUS.MINI is published T+1 (measured: about 05:07Z
    on the next day). When the free `metadata.get_dataset_range` shows a
    session newer than the stored quotes, one run is allowed outside the session
    so that session's close is stored that morning, not at the next open. This
    covers Friday's close and the day before a holiday;
  - `none` otherwise, with 0 provider requests.

  The stored close is the last regular-session 1-minute bar (15:59 ET). The
  16:00 closing-auction bar is excluded by the regular-session filter. This is
  a known difference from the official close, and it predates this work.

  The calendar (`usMarketCalendar`) covers NYSE holidays, early closes and DST.
  The market-data queue (`marketDataQueue`) asks the same gate,
  `marketSyncGate()`. With the market closed it claims nothing; pending quote
  and candle jobs drain at the next session. A chart range that is missing on a
  weekend therefore stays empty until Monday's open. The live feed and the mock
  provider are not gated. Extended hours are not covered: the gate is
  regular-session only.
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
  than 14 days, and 1-minute `market_candles` older than 30 days.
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

## 7. Rollout checklist (each step needs approval)

1. Apply the migrations with `npm run db:setup`. **Two are pending in
   production, and `migrate deploy` applies both:**
   - `20261217120000_enable_rls_remaining_tables` (RLS on 16 older tables;
     additive);
   - `20261230120000_data_infrastructure` (additive: 4 tables with RLS,
     2 columns, 2 unique indexes).

   Before you create the unique indexes, check for canonical duplicates. There
   were 0 on 2026-12-29. On a production-sized copy the second migration took
   about 220 ms of SQL; the comments index, about 108 ms, is the only write
   lock that matters. Deploy the new code **right after** the migration. The
   old code's upsert throws on a cross-provider duplicate under the new index
   (it would abort that batch only), and the new code cannot run without the
   new columns.
2. Deploy `bwsb-worker` and `bwsb-api`. Behaviour is unchanged until a flag is
   set, except for three things:
   - movers come from stored quotes;
   - no Databento request is made outside the regular session and its one
     closing sync (scheduled refresh and queue alike);
   - the dry-run retention report appears.
3. Read the dry-run retention report, then set `REDDIT_RETENTION_ENABLED=true`.
4. On `bwsb-worker`, set `MARKET_DATA_REFRESH_SECONDS=300` (the code default;
   production reportedly sets 60). It paces `refreshMarketQuotes` and
   `enqueueMarketDataJobs` only. The queue drain (`MARKET_QUEUE_POLL_SECONDS`,
   20 s) and the stored-quote movers (60 s) keep their intervals. No OHLCV bar
   is lost: quotes keep the latest bar, candles are fetched by gap, and
   EQUS.MINI publishes once a day (T+1). A new symbol is noticed up to 5 min
   later.
5. To add a paid fallback:
   - turn the provider's auto top-up and auto-renew **off** in its dashboard;
   - set the provider's key, `<P>_ENABLED=true`, `<P>_PREPAID_CREDITS` and
     `<P>_PREPAID_CREDITS_AS_OF` (read from the dashboard), and
     `REDDIT_PAID_PROVIDERS_ENABLED=true`;
   - confirm the budget variables;
   - watch `reddit.credits` and `reddit.budget` on the health endpoint.
6. For the gap since 2026-12-17, do a dry run of `reddit:recover`, then
   `--execute` with a request cap, once Arctic Shift serves that range again.
7. Measure real consumption (Databento portal, provider dashboards) for at
   least a week before stating that any cost went down.

### Rollback

- **Code:** redeploy the previous commits (bwsb `521646b`, fwsb `43dc749`). The
  schema stays compatible with them, except for the two unique indexes.
- **Unique indexes:** if the old code must run for long, drop
  `social_posts_canonical_reddit_id_uniq` and
  `social_comments_canonical_reddit_id_uniq`
  (about 5 ms on a production-sized copy). Otherwise a cross-provider
  duplicate aborts that batch with 23505.
- **Tables and columns:** leave them. They are additive, have RLS, and the old
  code ignores them. Dropping them loses the coverage, checkpoint, spend and
  provider-event history.
- **Flags:** every new behaviour beyond step 2 has an env flag; unsetting it
  restores the safe default without a redeploy.

## 8. Verification status (2026-12-30)

Full detail is in `.ai/reports/20261230-data-infrastructure-report.md`
(part 2) and `.ai/reports/20261230-provider-validation-report.md`, outside
this repository.

- **Commits:** bwsb `b5c4973`, `2a1d3f4` and this document's follow-up; fwsb
  `4da12c6`, `8b753af`. Branch `feat/data-infrastructure` in both repositories,
  not pushed.
- **Tests:** `npm test` 1568/1568; `npm run test:integration -- --only=disposable`
  11/11; `tsc`, `eslint .` and the build are clean. fwsb: vitest 747/747, the
  build passes.
- **Isolated E2E** (local Postgres, API and Vite; no production credentials):
  - Playwright: 93 passed, 15 failed, 20 skipped. Of the failures, one was this
    branch's contract drift (fixed in fwsb `8b753af`). The other 14 are older
    and unrelated: demo seed rows carry `sentiment`, test selectors and mocks
    no longer match the UI, and there is no banbets fixture. The 20 skips need
    ranked traders or banbets.
  - A network guard on the API process logged **0 outbound connection
    attempts** during Playwright and two route sweeps (222 requests, the
    second with `MARKET_DATA_PROVIDER=databento`). A missing symbol only
    enqueued jobs.
  - Private routes answered `Cache-Control: no-store`, anonymous requests got
    401, and no response carried another user's data.
- **Providers:** Arctic Shift is down (HTTP 500 on every API endpoint).
  SocialTap's keyless trial answered and matched the adapter. PullPush stays
  unverified (its search timed out). FetchLayer and ScrapeCreators were not
  probed (both need keys). Every paid provider stays disabled.
- **Known, older bug:** `/api/tickers/:t/overview` and `/mentions` return 500
  when `ticker_mentions` or `market_snapshots` holds rows (BigInt
  serialization). Production has 0 rows in both today.
- **Not exercised end to end:** Reddit worker failover (unit and integration
  tests only), and real Databento billing. The portal must confirm the
  charges.
