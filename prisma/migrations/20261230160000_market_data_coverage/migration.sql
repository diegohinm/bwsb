-- MARKET DATA COVERAGE — which provider intervals have been bought AND stored.
--
-- ADDITIVE ONLY: one new table and its index. Nothing existing is altered.
--
-- A row says: for this provider/dataset/schema and canonical symbol, the
-- half-open interval [range_start, range_end) was requested from the provider
-- and everything it returned was persisted to market_candles in the same
-- transaction. The market worker subtracts these intervals from a request
-- before it buys anything, so an interval is purchased once, across restarts
-- and across workers.
--
--   covered      the provider returned bars for this symbol in the interval
--                (minutes without a bar inside it had no trade)
--   empty        the provider answered, for a fully published interval, with
--                no bar for this symbol: a VERIFIED empty interval
--   invalidated  an operator marked it for re-acquisition (a provider
--                correction); ignored by the subtraction, kept for audit
--
-- No row means UNVERIFIED: never asked, or asked and failed. A missing bar is
-- therefore never read as missing coverage, and a failed download never reads
-- as coverage.
CREATE TABLE IF NOT EXISTS "market_data_coverage" (
    "id"                 UUID           NOT NULL DEFAULT gen_random_uuid(),
    "provider"           TEXT           NOT NULL,
    "dataset"            TEXT           NOT NULL,
    "schema"             TEXT           NOT NULL,
    "interval"           TEXT           NOT NULL,
    "symbol"             TEXT           NOT NULL,
    "range_start"        TIMESTAMPTZ(6) NOT NULL,
    "range_end"          TIMESTAMPTZ(6) NOT NULL,
    "status"             TEXT           NOT NULL,
    "records"            INTEGER        NOT NULL DEFAULT 0,
    "published_through"  TIMESTAMPTZ(6),
    "fetched_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
    "invalidated_at"     TIMESTAMPTZ(6),
    "invalidated_reason" TEXT,

    CONSTRAINT "market_data_coverage_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "market_data_coverage_range_check" CHECK ("range_end" > "range_start"),
    CONSTRAINT "market_data_coverage_records_check" CHECK ("records" >= 0),
    CONSTRAINT "market_data_coverage_status_check"
        CHECK ("status" IN ('covered', 'empty', 'invalidated'))
);

CREATE INDEX IF NOT EXISTS "market_data_coverage_lookup_idx"
    ON "market_data_coverage" ("provider", "dataset", "schema", "interval", "symbol", "range_end");

-- Service-role only, like every other worker table.
ALTER TABLE "market_data_coverage" ENABLE ROW LEVEL SECURITY;
