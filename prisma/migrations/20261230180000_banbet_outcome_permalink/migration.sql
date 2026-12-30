-- THE OFFICIAL VERDICT'S PERMALINK, KEPT AS NORMALIZED EVIDENCE.
--
-- ADDITIVE ONLY: one nullable column on wsb_banbets and a backfill of it.
--
-- A won/lost/expired Banbet links to the WSB bot message that decided it. That
-- link was read from the stored bot comment (social_comments.url), so deleting
-- the comment under the rolling 30-day retention of Reddit content would also
-- delete the record's provenance (measured 2026-12-30: 472 of the 668 decided
-- official Banbets point at a verdict comment older than 30 days). The record
-- keeps the permalink — an identifier, not content — so the full comment can
-- expire with everything else.
--
-- Nullable, no default: adding it is a catalog change, no table rewrite. The
-- backfill touches one row per decided Banbet (668 on 2026-12-30).
ALTER TABLE "wsb_banbets" ADD COLUMN IF NOT EXISTS "outcome_url" TEXT;

UPDATE "wsb_banbets" b
   SET "outcome_url" = c."url"
  FROM "social_comments" c
 WHERE c."external_id" = b."outcome_comment_id"
   AND b."outcome_url" IS NULL
   AND c."url" IS NOT NULL;
