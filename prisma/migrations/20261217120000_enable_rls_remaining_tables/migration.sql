-- ROW LEVEL SECURITY on the tables later migrations created without it.
--
-- Convention (prisma/README.md, "Row Level Security"; 0_init): every table in
-- `public` has RLS on and NO policies, so Supabase's browser-facing Data API
-- (the anon / authenticated roles) reads and writes nothing; every access goes
-- through bwsb, which connects as the tables' owner and bypasses RLS. 0_init
-- enabled it on the tables that existed then; the migrations below created
-- tables after it and did not, which left user rows (yolo_bets,
-- user_calendar_preferences, virtual_equity_snapshots, championship_entries) and
-- worker state readable AND writable by anyone holding the project's anon key.
--
-- A view runs with its owner's rights, so RLS on yolo_bets does not cover
-- championship_bets; its privileges are revoked instead, exactly like
-- championship_ranks in 20261216100000_community.
--
-- Additive only: no data, column or policy changes. ENABLE on a table that
-- already has RLS (a database fixed by hand) is a no-op. bwsb's own queries are
-- unaffected — the owner role bypasses RLS (no FORCE ROW LEVEL SECURITY).

-- 20260731090000_arctic_shift_worker_state
ALTER TABLE "reddit_worker_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "reddit_ingestion_cursors" ENABLE ROW LEVEL SECURITY;
-- 20260802170000_earnings_calendar
ALTER TABLE "earnings_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_calendar_preferences" ENABLE ROW LEVEL SECURITY;
-- 20260803120000_virtual_equity_snapshots
ALTER TABLE "virtual_equity_snapshots" ENABLE ROW LEVEL SECURITY;
-- 20260805120000_social_ticker_associations
ALTER TABLE "social_post_tickers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "social_comment_tickers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ticker_aliases" ENABLE ROW LEVEL SECURITY;
-- 20260911100000_ticker_activity
ALTER TABLE "ticker_activity" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ticker_activity_authors" ENABLE ROW LEVEL SECURITY;
-- 20260911120000_market_data_queue
ALTER TABLE "market_data_jobs" ENABLE ROW LEVEL SECURITY;
-- 20260911130000_market_candles
ALTER TABLE "market_candles" ENABLE ROW LEVEL SECURITY;
-- 20260911140000_reddit_sync_state_and_mindcase_budget
ALTER TABLE "mindcase_usage_events" ENABLE ROW LEVEL SECURITY;
-- 20260928120000_yolo_arena_bets
ALTER TABLE "yolo_bets" ENABLE ROW LEVEL SECURITY;
-- 20261215150000_championships
ALTER TABLE "championships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "championship_entries" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON championship_bets FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 -- The roles exist on Supabase only; a plain local Postgres has neither.
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
  EXECUTE format('REVOKE ALL ON championship_bets FROM %I', role_name);
 END LOOP;
END $$;
