-- JOB LEASES — one row per scheduled worker job that must not run twice at once.
--
-- The job loop's in-process guard (lib/jobRunner.ts) only protects one worker
-- process against itself. During a Render deploy the old and the new worker run
-- side by side, and both would start the same provider-calling job — paying for
-- the same rows twice and racing the same checkpoints. A job marked `exclusive`
-- takes this lease before it runs:
--
--   locked_by     process that holds it (host:pid:random), NULL when free
--   locked_until  expiry; renewed while the job runs, so a crashed holder
--                 frees the job on its own within one lease period
--
-- Same shape as the lease already in reddit_worker_state. Rows are created on
-- first use (INSERT ... ON CONFLICT) and never deleted.
--
-- Additive only: one new table and RLS. Nothing existing is touched.

CREATE TABLE IF NOT EXISTS "job_leases" (
    "job_name"     TEXT           NOT NULL,
    "locked_by"    TEXT,
    "locked_until" TIMESTAMPTZ(6),
    "updated_at"   TIMESTAMPTZ(6) NOT NULL DEFAULT now(),

    CONSTRAINT "job_leases_pkey" PRIMARY KEY ("job_name")
);

-- bwsb connects as the service role and bypasses RLS; with RLS on and no
-- policies, an anon/authenticated Supabase client reads nothing.
ALTER TABLE "job_leases" ENABLE ROW LEVEL SECURITY;
