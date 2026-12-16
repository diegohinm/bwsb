# YOLOPulse Dashboard verification

December 16, 2026. All operational timestamps below are UTC. The observations apply to the two local API configurations tested. No separate production deployment was verified.

## Why the dashboards differed

The frontend's default API is localhost port 4000. Docker Compose publishes port 8081. The two backend environment files target different databases. Their migration histories, content and worker histories differ.

### Compose on port 8081

* Only the API was running in this Compose project. Workers are opt-in. The API returned HTTP 200 with empty pulse, trending and strip results. The running image returned the older, unbounded Banbet response to a feed preview and HTTP 401 for tournaments. Rebuild before pairing this image with the updated UI.
* PostgreSQL had all 33 migrations, no unfinished migrations, indexes on the inspected ingestion and snapshot tables, 131 ticker records, zero posts and 10,900 Arctic Shift comments from wallstreetbets. Only 14 comments had ticker tags. The latest comment was dated December 2 at 02:35:09. There were no pulse snapshots, non-mock rankings or current quotes. The 24-hour ranking window had no eligible data. The pulse job normally writes even an insufficient-sample snapshot. Here there was no recorded execution.
* Worker history held four successful or unchanged Banbet syncs only. The last finished December 2 at 04:19:14. The bot and importer checkpoints last succeeded at 04:18:39 and 04:19:11 respectively. No failed job was recorded. No other job had a recorded run or a next execution with this stack stopped.
* Of 3,198 real confirmed bets, 754 wins and 1,895 losses had official outcome IDs. Another 545 awaited an outcome, all expired and unscored. Four were open. The 33 unresolved December 2 and 4 deadlines all fell after the last stored comment. Reddit may have subsequently published verdicts. Their absence in this store cannot establish a loss or a parser failure.
* The latest stored prediction was published December 1 at 23:40:02. The feed already ordered by prediction time with deterministic tie breakers. No cache, page or date filter explained the age. Of 26 missing display names, 25 had unresolved author keys. Only one matching parent comment was stored and it had a hash. The bot's creation reply can omit the bettor. Parent recovery uses the command author's hash, and a public result can supply the name. Account deletion cannot be inferred from missing parents.
* Compose had Banbet sync disabled, no shared worker secret, no Databento credential and a mock social provider setting. The scheduled Reddit pair uses its own Arctic Shift source router. The legacy loop flags do not enable that pair. No Compose data or configuration was changed.

### Development API on port 4000

The initial API returned HTTP 500 for both feed and championship list. Only 29 migrations were installed. There were two legacy candidate Banbets, no championship or community tables, and no outcome IDs column. The job log showed missing leases for Reddit, Banbet and quote jobs, a missing estimated-time column during candidate import, and missing profiles during native resolution. Meanwhile DB-only pulse and ranking calculations were succeeding on previously stored posts and comments. A fresh calculation timestamp does not guarantee fresh input.

With explicit approval, Prisma deployed exactly the following pending migrations to the database in bwsb/.env. The final migration finished at 22:45:55. Verification found 33 finished migrations and zero unfinished migrations. No schema files were changed, no reset or seed ran against this database, and no checkpoints were rewritten by hand.

1. 20261201223216_add_banbet_ybs_v1
2. 20261215120000_job_leases
3. 20261215150000_championships
4. 20261216100000_community

The feed then returned HTTP 200, five predictions ordered by publication time and null points on an overdue unresolved prediction. Tournaments returned HTTP 200 with an empty list. The ranking and marquee endpoints returned the same 12 entries' snapshot time. The first-ranked symbol returned two stored excerpts. At 22:48:57 the running importer had persisted 709 confirmed records including 571 with official outcome IDs. None of the 134 awaiting outcomes had points. These are intermediate counts during catch-up.

## Worker evidence

The following table uses worker_runs, Reddit cursors and the existing ingestion status endpoint. Times in the middle columns are the last observations in the pre-deployment sample at 22:40 UTC, all on December 16 unless indicated. These are completion times. The scheduler is interval-based and does not persist an exact next-start timestamp for every job. The cadence column gives the normal interval until the next tick, subject to leases, backoff and the per-thread next_sync_at.

| Job and input | Cadence | Prior success | Prior failure and reason |
| --- | --- | --- | --- |
| syncRedditPosts, authorized scope and archive | 10 min | 18:38:01 | 22:33:57 missing lease table |
| syncRedditComments, eligible threads | 1 min tick | 18:42:07 | 22:40:54 missing lease table |
| refreshSocialPulse, stored content | 10 min | 22:34:16 | 10:22:12 connection pool timeout |
| refreshTickerSocialMetrics, extracted associations | 5 min | 22:39:08 | 22:34:09 transaction start timeout |
| refreshTickerStrip, tagged posts and comments | 5 min | 22:39:07 | 10:22:12 connection pool timeout |
| refreshMarketPulse, classified mentions | 5 min | 22:39:03 | 10:22:12 connection pool timeout |
| syncWsbBanbets, bot stream and verdict matching | 1 min | none recorded | 22:40:53 missing lease table |
| refreshWsbBanbets, candidate extraction | 15 min | Dec 4 11:02:11 | 22:34:04 missing created_at_estimated |
| resolveYoloBets, native bets | 15 min | 18:37:55 | 22:34:04 missing community_profiles |
| refreshMarketQuotes, Databento | 5 min | Dec 2 19:05:26 | 22:40:48 missing lease table |

Sentiment is part of the existing ingestion and aggregation path. No second sentiment system, scoring formula, ranking, scheduler or quote provider was added. The scheduled Reddit router uses Arctic Shift first, with the configured budget and fallback policy. The tracked scope remained wallstreetbets. It uses original posted_at, independent fetched_at, per-source and thread cursors, overlap, bounded pages, duplicate checks and checkpoint updates after persistence. The archive defaults include a 30-second overlap, up to five pages per sync, a failure threshold of three and a recovery probe after five minutes. The separate Banbet stream reads one page per tick, followed by bounded parsing, reconciliation and parent recovery. A successful collection can precede import of the newest prediction. Existing job history also shows skipped ticks when another runner held a lease. No additional scheduler or manual backfill was started.

## Implementation

* BetsFeed now uses a responsive grid with separate financial fields, local compact dates, exact timestamps, remaining time, author and source, accessible details or Reddit links and a five-item preview. Recent and Top preserve backend sorting. Hot was removed. Unfiltered Recent shows a stale-feed warning after two days, independently of the collection timestamp. The threshold follows Arena's existing two-day archive grace period.
* The predictions service and Arena route expose Banbet sync metadata for previews using the same delay threshold as Arena coverage. They retain official results including a bot-declared expiration, project overdue unknown results as unresolved and suppress scores for non-decisive results. Historical scoring now selects only won and lost records. No historical result, XP or achievement was manufactured. Verified Reddit account records are required for shared identities. External users receive a Reddit avatar and no native level.
* ArenaPanel retains its trophy and selector throughout loading, errors and Coming Soon. LeaderboardPanel uses the same championship selection and standings response as the full page. It shows vacant podium slots, positions 4–10, native profile interactions, the viewer highlight, and additional awards only when supplied. The schema currently has three prizes and no commercial name field. No historical movement or personal rank outside the Top 10 is inferred.
* DashboardPage, useTrendingTickers, TrendingTickersPanel and MarketTickerStrip share one 24-hour ranking request. TickerInsightPanel uses its leader, stored delayed quote, stance and mention count. The fixture and promotional classification were removed. The new read-only GET /api/dashboard/top-mentions/:symbol returns up to two high-scoring excerpts from the most recent 200 stored posts and 200 comments for that ticker over 24 hours. It excludes mock content, removed text and untrusted links. The source tables store author hashes only, so the UI credits the subreddit without exposing hashes.
* The dashboard routes and worker run repository distinguish failed calculations from empty results. A failure with no usable snapshot returns HTTP 503. Otherwise refreshFailed accompanies the retained snapshot and MarketPulsePanel or TrendingTickersPanel offers retry. The normal stale threshold still applies. Hub keeps the existing three icons, validated URLs, keyboard tooltips and server-enforced Lounge access.
