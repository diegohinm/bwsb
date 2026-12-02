# Deploying the official WSB BanBet pipeline

What to run, in what order, and what to check afterwards. Every command here is
one a person types; nothing in this document happens automatically.

## What this deploy contains

A migration, four worker behaviours and three new public endpoints.

```
Arctic Shift (free, author=verified-trader)
        │  one paced request per tick, own checkpoint (BANBET_BOT)
        ▼
social_comments ──────────────┐
        │                     │  parent comments fetched 50 at a time
        │                     │  by /api/comments/ids
        ▼                     ▼
banbetIngest            banbetParentRecovery
  own checkpoint          attributes a bet to its bettor
  (BANBET_INGEST)
        │
        ├── reconciliation: verdicts that settled nothing, re-examined
        ▼
wsb_banbets  (scored at ingestion, YBS v1)
        ▼
/api/arena/leaderboard          sort · search · page · coverage
/api/arena/banbets/user/:handle one user's history, paginated
/api/arena/banbets/coverage     ingestion and archive status
```

## 1. Migration — run it BEFORE the code

```bash
cd bwsb
npm run prisma:status          # expect: 20261201223216_add_banbet_ybs_v1 not applied
npm run db:setup               # = prisma migrate deploy
npm run prisma:status          # expect: Database schema is up to date
```

`20261201223216_add_banbet_ybs_v1` is **additive only**: twelve
`ADD COLUMN IF NOT EXISTS`, all NULLable or defaulted, plus one partial
`CREATE UNIQUE INDEX IF NOT EXISTS`. No `DROP`, no `TRUNCATE`, no `DELETE`, no
`ALTER COLUMN`, no rewrite of an existing row.

> **It was hand-written on purpose.** `prisma migrate diff` additionally
> proposed dropping six trigram indexes that exist on the databases but are not
> recorded in `schema.prisma` — they were added out of band, and the bot-message
> scan depends on `social_comments_author_trgm_idx`. Those drops were removed.
> `migrate diff` will keep reporting that drift until the schema records the
> indexes; do not "fix" it by applying the generated drops.

Deploying the code first fails loudly rather than quietly:
`The column wsb_banbets.created_at_estimated does not exist`.

## 2. Deployment order

1. **Migration** (above).
2. **Worker** (`bwsb-worker`) — it owns the checkpoints. Starting it first
   means collection and ingestion begin while the API is still on the old
   build; the old API reads the same columns and is unaffected.
3. **API** (`bwsb-api`).
4. **Frontend** (`fwsb`) — last, because the new board calls
   `/api/arena/banbets/user/:handle` and reads `meta.coverage`. Shipping it
   before the API would show the coverage strip as absent and the username as
   unselectable; nothing breaks, but there is no reason to.

Rolling back the frontend alone is safe at any time. Rolling back the API
alone is safe. **Rolling back the migration is not offered**: the new columns
hold the only copy of the bot's reported duration, its published record and the
score components, so dropping them discards data that would have to be
re-collected from the archive. If the code must be reverted, leave the columns
in place — the previous build ignores them.

## 3. Environment

Eight variables, all defaulted, all in `.env.example` and `render.yaml`. A
deploy that sets none of them behaves correctly.

| Variable | Default | What it does |
|---|---|---|
| `WSB_BANBET_ENABLED` | `true` | Kill switch for the whole job |
| `WSB_BANBET_BOT_AUTHOR` | `verified-trader` | The only author treated as the bot |
| `WSB_BANBET_SUBREDDIT` | `wallstreetbets` | Community the protocol runs in |
| `WSB_BANBET_REFRESH_SECONDS` | `60` | Job interval |
| `WSB_BANBET_FETCH_LIMIT` | `100` | Comments per archive page (API max is 100) |
| `WSB_BANBET_INITIAL_LOOKBACK_DAYS` | `35` | How far back a fresh checkpoint starts |
| `WSB_BANBET_OVERLAP_SECONDS` | `120` | Checkpoint rewind, so a shared second is not stepped over |
| `WSB_BANBET_REQUEST_TIMEOUT_MS` | `30000` | Per-request timeout |

Reused, not shadowed: `ARCTIC_SHIFT_BASE_URL`, `ARCTIC_SHIFT_REQUEST_DELAY_MS`,
`REDDIT_USER_AGENT`.

**Provider cost is zero.** Arctic Shift is free and unmetered. One search
request and at most one batched id request per tick. No Mindcase call, no
Databento call, and nothing on the public routes can reach a metered provider.

## 4. Historical backfill — explicit, never automatic

The scheduled job deliberately fetches **one page per tick**, so it cannot turn
into an unbounded crawl. Catching up on months is a command somebody runs.

```bash
# Look first. No provider request, no write.
npm run wsb:banbets:backfill -- --dry-run

# Then walk the archive forward from the checkpoint. Repeat until it reports
# "reached end of history: yes".
npm run wsb:banbets:backfill -- --fetch --resume --max-pages 40

# Then process what was collected, 500 messages at a time, until `created`
# and `resolved` both reach 0.
npm run wsb:banbets:backfill
```

A full six-month history is roughly 6,000 comments: 60 archive pages and a dozen
processing passes. Expect `422 Timeout. Maybe slow down a bit` along the way —
the client waits it out and retries, and `providerThrottles` counts how often.

`--resume` continues from the stored checkpoint; `--from` targets a window and
refuses to be combined with `--resume`. The checkpoint only ever advances over
rows that were durably written.

## 5. Attribution and reconciliation

Both run automatically each tick, bounded. Run them by hand to clear a backlog
faster after a big backfill:

```bash
# Who placed each bet. One batched archive request per 50 bets.
npm run wsb:banbets:recover-bettors -- --dry-run
npm run wsb:banbets:recover-bettors -- --limit 500

# Verdicts that settled nothing, re-examined. Database only, free.
npm run wsb:banbets:reconcile -- --dry-run
npm run wsb:banbets:reconcile -- --limit 1000 --passes 10
```

## 6. Rescoring

Only when a coefficient in `banbetScore.config.ts` changes, and only
deliberately — a published score is a number people compare against each other.

```bash
npm run wsb:banbets:rescore -- --dry-run
npm run wsb:banbets:rescore -- --batch-size 500      # repeat until examined=0
```

Scoring is pure arithmetic over entry price, target price and reported
duration, all stored on the row. Re-running at the same version is a no-op,
which is what lets `--dry-run` promise its numbers are the real ones.

## 7. Verification

### Read-only, safe anywhere including production

```bash
npm run wsb:banbets:coverage              # month-by-month, both sides
npm run wsb:banbets:coverage -- --probe   # + ask the archive what it holds
npm run wsb:banbets:audit                 # awaiting / unscored / exclusions
```

`coverage` exists because two timestamps do not establish continuity: a corpus
holding June and one December comment has the same oldest and newest row as a
complete six-month archive. It counts every month separately.

### SQL

```sql
-- Confirmed, resolved, scored, and the bets nobody can be attributed to.
SELECT count(*)                                                      AS confirmed,
       count(*) FILTER (WHERE status IN ('won','lost','expired'))    AS resolved,
       count(*) FILTER (WHERE score_delta IS NOT NULL)               AS scored,
       count(*) FILTER (WHERE status = 'awaiting_outcome')            AS awaiting,
       count(*) FILTER (WHERE username_hash LIKE 'unresolved\_%'
                           OR username_hash = 'anon_unknown')        AS unidentified
  FROM wsb_banbets
 WHERE confirmation = 'confirmed' AND is_mock = false;

-- The three checkpoints. They must never be equal by accident: each is a
-- different walk and sharing one would drag another backwards.
SELECT content_type, last_created_at, last_successful_sync_at, consecutive_failures
  FROM reddit_ingestion_cursors
 WHERE content_type IN ('COMMENTS','BANBET_BOT','BANBET_INGEST');

-- Any hole in the collected corpus. This is the check that would have caught
-- the 112-day gap the first deploy shipped with.
WITH ordered AS (
  SELECT posted_at, lag(posted_at) OVER (ORDER BY posted_at) AS prev
    FROM social_comments WHERE body ILIKE '%banbet%'
)
SELECT prev, posted_at, EXTRACT(EPOCH FROM (posted_at - prev)) / 86400 AS gap_days
  FROM ordered
 WHERE prev IS NOT NULL AND posted_at - prev > interval '2 days'
 ORDER BY gap_days DESC;

-- The board itself.
SELECT count(DISTINCT username_hash) AS rankable_traders
  FROM wsb_banbets
 WHERE confirmation = 'confirmed' AND is_mock = false
   AND status IN ('won','lost','expired')
   AND username_hash NOT LIKE 'unresolved\_%'
   AND username_hash <> 'anon_unknown';
```

### HTTP

```bash
curl -s "$API/api/arena/banbets/coverage" | jq .
curl -s "$API/api/arena/leaderboard?type=banbet&period=alltime&pageSize=5" | jq '.meta.coverage, .data[0]'
curl -s "$API/api/arena/leaderboard?type=banbet&period=alltime&sort=winRate&pageSize=5" | jq '[.data[] | {handle, rank, winRate}]'
curl -s "$API/api/arena/banbets/user/<handle>" | jq '.data.official, .data.captured'
```

Two things to look for in the response:

- **No `anon_` or `unresolved_` string anywhere.** The internal author hash must
  not reach a client; the public key is the handle the bot itself publishes.
- **`rank` does not change when `sort` does.** It is the YOLO Score standing,
  frozen before any column sort.

### Worker

```sql
SELECT started_at, status, metadata
  FROM worker_runs
 WHERE job_name = 'syncWsbBanbets'
 ORDER BY started_at DESC
 LIMIT 5;
```

A healthy quiet tick reports `success_without_change`. Worth watching:
`parseFailures` and `invalidDeadlines` (the bot has changed its format four
times so far), `identityConflictsRejected`, `ambiguousResults`, and
`reconcileStillUnmatched`.

## 8. What must not be run

- `npm run db:reset` / `prisma migrate reset` — drops the database.
- `npm run db:seed` against a real database — the demo rows are `is_mock = true`
  and excluded from every banbet statistic, but there is no reason for them.
- `npm run test:integration` against anything but the dedicated Supabase TEST
  project. It writes fixtures, and `src/__integration__/requireTestDatabase.ts`
  refuses unless `TEST_DATABASE=true`, `NODE_ENV` is not `production`, and the
  connection string's project ref matches `SUPABASE_URL`.
