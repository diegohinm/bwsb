-- YOLOPulse BanBet Score (YBS) v1 — additive only.
--
-- NOTHING IS DROPPED OR REWRITTEN. `prisma migrate diff` also proposed
-- dropping six trigram indexes that exist on the databases but not in
-- schema.prisma; they were added out of band, the bot-message scan depends on
-- `social_comments_author_trgm_idx`, and dropping them is not part of this
-- change. They are deliberately left in place, which means `migrate diff` will
-- keep reporting that drift until the schema records them.
--
-- Every column is NULLable or has a default, so this applies to a populated
-- table without touching a single existing row.

ALTER TABLE "wsb_banbets"
  -- Provenance of the verdict, and the key that stops one published outcome
  -- from being counted twice.
  ADD COLUMN IF NOT EXISTS "outcome_comment_id"            TEXT,
  -- The bot's reported elapsed time, and how coarsely it was reported.
  ADD COLUMN IF NOT EXISTS "duration_seconds"              INTEGER,
  ADD COLUMN IF NOT EXISTS "duration_precision"            TEXT,
  -- TRUE when created_at was reconstructed from resolution minus duration.
  ADD COLUMN IF NOT EXISTS "created_at_estimated"          BOOLEAN NOT NULL DEFAULT false,
  -- The bot's rounded Move column, kept beside the exact figure.
  ADD COLUMN IF NOT EXISTS "reported_move_pct"             DECIMAL,
  -- The official WSB accumulated record, as a snapshot.
  ADD COLUMN IF NOT EXISTS "bot_reported_wins"             INTEGER,
  ADD COLUMN IF NOT EXISTS "bot_reported_losses"           INTEGER,
  ADD COLUMN IF NOT EXISTS "bot_reported_win_rate"         DECIMAL,
  ADD COLUMN IF NOT EXISTS "bot_record_updated_at"         TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "bot_record_source_comment_id"  TEXT,
  -- YBS components, stored so a score can be explained without recomputing.
  ADD COLUMN IF NOT EXISTS "magnitude_factor"              DECIMAL,
  ADD COLUMN IF NOT EXISTS "speed_factor"                  DECIMAL;

-- One outcome comment settles at most one banbet. Partial, so the many rows
-- with no outcome yet are not treated as duplicates of each other.
CREATE UNIQUE INDEX IF NOT EXISTS "wsb_banbets_outcome_comment_id_key"
  ON "wsb_banbets" ("outcome_comment_id")
  WHERE "outcome_comment_id" IS NOT NULL;
