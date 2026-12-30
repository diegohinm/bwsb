-- DATA INFRASTRUCTURE — multi-provider Reddit failover, shared coverage, the
-- paid-provider budget ledger, historical recovery jobs, cache versions, and
-- canonical Reddit id uniqueness.
--
-- ADDITIVE ONLY. Two columns with defaults on an existing table, four new
-- tables, two new unique indexes. Nothing is dropped, renamed or rewritten.
--
-- The unique indexes were checked before being written: on 2026-12-29 the
-- production data had 0 duplicate canonical ids in social_posts (3,107 rows)
-- and social_comments (42,245 rows). 2,542 comments store a bare reddit_id
-- and the rest a t1_ fullname, so uniqueness is on the CANONICAL (prefix-free)
-- form — the same id stored both ways must collide, not coexist.

-- ── circuit breaker state on the existing per-provider cursor ───────────────
ALTER TABLE "reddit_ingestion_cursors"
  ADD COLUMN IF NOT EXISTS "circuit_state" TEXT NOT NULL DEFAULT 'CLOSED',
  ADD COLUMN IF NOT EXISTS "consecutive_successes" INTEGER NOT NULL DEFAULT 0;

-- Rows benched by the previous two-provider router (future cooldown_until)
-- are OPEN in the new vocabulary. Rows whose bench already expired stay CLOSED
-- and are treated as HALF_OPEN by the code until a valid probe closes them.
UPDATE "reddit_ingestion_cursors"
   SET "circuit_state" = 'OPEN'
 WHERE "cooldown_until" IS NOT NULL AND "cooldown_until" > now() AND "circuit_state" = 'CLOSED';

-- ── shared coverage ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "reddit_coverage_intervals" (
    "id"           UUID           NOT NULL DEFAULT gen_random_uuid(),
    "subreddit"    TEXT           NOT NULL,
    "content_type" TEXT           NOT NULL,
    "provider"     TEXT           NOT NULL,
    "start_at"     TIMESTAMPTZ(6) NOT NULL,
    "end_at"       TIMESTAMPTZ(6) NOT NULL,
    "status"       TEXT           NOT NULL,
    "origin"       TEXT           NOT NULL DEFAULT 'live',
    "items"        INTEGER        NOT NULL DEFAULT 0,
    "pages"        INTEGER        NOT NULL DEFAULT 0,
    "reason"       TEXT,
    "created_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

    CONSTRAINT "reddit_coverage_intervals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reddit_coverage_intervals_range_chk" CHECK ("end_at" >= "start_at"),
    CONSTRAINT "reddit_coverage_intervals_status_chk" CHECK ("status" IN ('complete','partial','missing','unverified')),
    CONSTRAINT "reddit_coverage_intervals_type_chk" CHECK ("content_type" IN ('POSTS','COMMENTS'))
);
CREATE INDEX IF NOT EXISTS "reddit_coverage_stream_idx"
    ON "reddit_coverage_intervals" ("subreddit", "content_type", "end_at" DESC);
CREATE INDEX IF NOT EXISTS "reddit_coverage_status_idx"
    ON "reddit_coverage_intervals" ("status", "subreddit", "content_type", "start_at");
ALTER TABLE "reddit_coverage_intervals" ENABLE ROW LEVEL SECURITY;

-- ── shared paid-provider budget ledger ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS "reddit_provider_spend" (
    "id"            UUID           NOT NULL DEFAULT gen_random_uuid(),
    "provider"      TEXT           NOT NULL,
    "period"        TEXT           NOT NULL,
    "kind"          TEXT           NOT NULL,
    "status"        TEXT           NOT NULL,
    "operation"     TEXT,
    "reserved_usd"  DECIMAL(12,6)  NOT NULL DEFAULT 0,
    "estimated_usd" DECIMAL(12,6)  NOT NULL DEFAULT 0,
    "actual_usd"    DECIMAL(12,6),
    "basis"         TEXT           NOT NULL DEFAULT 'estimated',
    "units"         INTEGER        NOT NULL DEFAULT 0,
    -- Of "units", how many drew on prepaid credits (the rest: subscription units).
    "credit_units"  INTEGER        NOT NULL DEFAULT 0,
    "note"          TEXT,
    "created_at"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "settled_at"    TIMESTAMPTZ(6),

    CONSTRAINT "reddit_provider_spend_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reddit_provider_spend_kind_chk" CHECK ("kind" IN ('reservation','commitment','prepaid_purchase','adjustment')),
    CONSTRAINT "reddit_provider_spend_status_chk" CHECK ("status" IN ('reserved','settled','released')),
    CONSTRAINT "reddit_provider_spend_period_chk" CHECK ("period" ~ '^[0-9]{4}-[0-9]{2}$'),
    CONSTRAINT "reddit_provider_spend_credit_units_chk" CHECK ("credit_units" >= 0)
);
CREATE INDEX IF NOT EXISTS "reddit_provider_spend_period_idx" ON "reddit_provider_spend" ("period", "provider");
CREATE INDEX IF NOT EXISTS "reddit_provider_spend_status_idx" ON "reddit_provider_spend" ("status", "created_at");
-- One commitment row per provider per month, so recording it is idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS "reddit_provider_spend_commitment_uniq"
    ON "reddit_provider_spend" ("provider", "period") WHERE "kind" = 'commitment';
ALTER TABLE "reddit_provider_spend" ENABLE ROW LEVEL SECURITY;

-- ── historical recovery jobs ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "reddit_recovery_jobs" (
    "id"              UUID           NOT NULL DEFAULT gen_random_uuid(),
    "subreddit"       TEXT           NOT NULL,
    "content_type"    TEXT           NOT NULL,
    "provider"        TEXT           NOT NULL,
    "range_start"     TIMESTAMPTZ(6) NOT NULL,
    "range_end"       TIMESTAMPTZ(6) NOT NULL,
    "cursor_at"       TIMESTAMPTZ(6),
    "status"          TEXT           NOT NULL DEFAULT 'planned',
    "dry_run"         BOOLEAN        NOT NULL DEFAULT true,
    "max_requests"    INTEGER        NOT NULL,
    "max_cost_usd"    DECIMAL(12,6)  NOT NULL DEFAULT 0,
    "requests_made"   INTEGER        NOT NULL DEFAULT 0,
    "items_stored"    INTEGER        NOT NULL DEFAULT 0,
    "est_requests"    INTEGER        NOT NULL DEFAULT 0,
    "est_cost_usd"    DECIMAL(12,6)  NOT NULL DEFAULT 0,
    "actual_cost_usd" DECIMAL(12,6)  NOT NULL DEFAULT 0,
    "priority"        INTEGER        NOT NULL DEFAULT 1,
    "error"           TEXT,
    "created_at"      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "updated_at"      TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "finished_at"     TIMESTAMPTZ(6),

    CONSTRAINT "reddit_recovery_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reddit_recovery_jobs_range_chk" CHECK ("range_end" > "range_start"),
    CONSTRAINT "reddit_recovery_jobs_status_chk" CHECK ("status" IN ('planned','running','paused','completed','failed','cancelled'))
);
CREATE INDEX IF NOT EXISTS "reddit_recovery_jobs_status_idx"
    ON "reddit_recovery_jobs" ("status", "priority", "created_at");
ALTER TABLE "reddit_recovery_jobs" ENABLE ROW LEVEL SECURITY;

-- ── cross-process cache versions ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "cache_versions" (
    "namespace"  TEXT           NOT NULL,
    "version"    BIGINT         NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

    CONSTRAINT "cache_versions_pkey" PRIMARY KEY ("namespace")
);
ALTER TABLE "cache_versions" ENABLE ROW LEVEL SECURITY;

-- ── canonical Reddit identity ───────────────────────────────────────────────
-- One row per Reddit post / comment, whichever provider returned it and
-- whether the id was stored as a fullname (t3_/t1_) or bare.
CREATE UNIQUE INDEX IF NOT EXISTS "social_posts_canonical_reddit_id_uniq"
    ON "social_posts" ((regexp_replace("reddit_id", '^t[0-9]_', '')))
    WHERE "reddit_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "social_comments_canonical_reddit_id_uniq"
    ON "social_comments" ((regexp_replace("reddit_id", '^t[0-9]_', '')))
    WHERE "reddit_id" IS NOT NULL;
