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
  `meta.credits_charged`, ScrapeCreators `credits_charged`). A failed request
  is released.
- **Levels.** 70% of the maximum is a warning, 90% critical, 100% blocked. A
  block stops every paid request; free providers are unaffected.
- **Billing models.** Per request, page, record or credit, using the
  documented price or `<P>_COST_PER_UNIT_USD`. A subscription is booked once
  per month (`<P>_MONTHLY_COMMITMENT_USD`) and its included units are billed
  at 0 (`<P>_INCLUDED_UNITS`). `<P>_PREPAID_CREDITS` is parsed but **not yet
  used** by the ledger.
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
  - `none` otherwise, with 0 provider requests.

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
  served to another. No per-user namespace is in use yet.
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
  - the banbet bot's own comments.

  The same flag and cutoff clean `reddit_coverage_intervals` rows whose range
  ended before the cutoff. There is one row per sync, so without this the table
  would grow without bound.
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

1. Apply migration `20261230120000_data_infrastructure` (additive: 4 tables
   with RLS, 2 columns, 2 unique indexes) with `npm run db:setup`. Before you
   create the unique indexes, check for canonical duplicates. There were 0 on
   2026-12-29.
2. Deploy `bwsb-worker` and `bwsb-api`. Behaviour is unchanged until a flag is
   set, except for three things:
   - movers come from stored quotes;
   - no Databento request is made outside the regular session and its one
     closing sync (scheduled refresh and queue alike);
   - the dry-run retention report appears.
3. Read the dry-run retention report, then set `REDDIT_RETENTION_ENABLED=true`.
4. To add a paid fallback:
   - set the provider's key and `<P>_ENABLED=true`, and
     `REDDIT_PAID_PROVIDERS_ENABLED=true`;
   - confirm the budget variables;
   - watch the health endpoint.
5. For the gap since 2026-12-17, do a dry run of `reddit:recover`, then
   `--execute` with a request cap, once Arctic Shift serves that range again.
