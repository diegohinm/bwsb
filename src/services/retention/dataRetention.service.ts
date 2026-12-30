import { Prisma } from "@prisma/client";

import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { BANBET_BOT_AUTHOR_HASH } from "../arena/banbetIngest.service.js";
import { getRedditSourcesConfig } from "../reddit/sources/sourceConfig.js";

/**
 * ROLLING RETENTION — 30 days of Reddit content by PUBLICATION time, plus the
 * market-side tables that grew without bound (market_data_jobs: 1.53 M rows,
 * 663 MB on 2026-12-30, 1.35 M of them FAILED quote jobs).
 *
 * SAFE BY CONSTRUCTION:
 *   - DRY RUN unless REDDIT_RETENTION_ENABLED=true (and MARKET_RETENTION_ENABLED
 *     for the market tables). The dry run only counts — it is what the report
 *     reviews before anybody switches deletion on.
 *   - BATCHED: at most `batchSize` rows per statement and `maxBatches`
 *     statements per run, oldest first. No large uncontrolled DELETE.
 *   - COMPETITIVE RECORDS ARE KEPT whatever their age: every comment or post a
 *     banbet points at (command, bot reply, outcome, bot record source, thread)
 *     and every message from the banbet bot itself. Leaderboards, resolution
 *     and evidence depend on them.
 *   - PREDICTION EVIDENCE IS KEPT: a ticker's 1-minute bars stay from the
 *     entry time of its earliest still-active bet (OPEN_BET_EVIDENCE).
 *   - Ticker link rows go with their content (FK ON DELETE CASCADE). Derived
 *     snapshots and aggregates are NOT recomputed or deleted: windows older
 *     than the retention period simply stop having raw rows behind them.
 */

/** Extra life of missing/partial coverage rows beyond the Reddit cutoff. */
export const COVERAGE_GAP_DAYS = 365;

/**
 * A minute bar an OPEN prediction may still be resolved against. The resolver
 * (arena/betResolution.service) reads the finest bars in the bet's whole window,
 * from entry to expiry, and calls a bet lost when none of them touched the
 * target. Deleting the old minutes of a bet that runs longer than the retention
 * period would leave only its recent minutes, and a touch in the deleted part
 * would turn a win into a loss. So minutes of a ticker are kept from the entry
 * time of its earliest still-active bet; resolution releases them.
 */
const OPEN_BET_EVIDENCE = Prisma.sql`EXISTS (
  SELECT 1 FROM yolo_bets y
   WHERE y.status = 'active'
     AND upper(y.ticker) = x.ticker
     AND x."timestamp" >= y.entry_timestamp)`;

export type RetentionTableReport = {
  table: string;
  cutoff: string;
  eligibleRows: number;
  preservedRows: number;
  deletedRows: number;
  /** Rough size of the eligible rows, from pg's average row width. */
  estimatedBytes: number | null;
  batches: number;
};

export type RetentionReport = {
  dryRun: boolean;
  marketDryRun: boolean;
  retentionDays: number;
  tables: RetentionTableReport[];
  durationMs: number;
};

/** Canonical ids of every Reddit item a competitive record depends on. */
export async function competitiveRedditIds(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT DISTINCT regexp_replace(v.id, '^t[0-9]_', '') AS id
      FROM wsb_banbets b
      CROSS JOIN LATERAL (VALUES
        (b.reddit_comment_id), (b.reddit_post_id), (b.bot_reply_comment_id),
        (b.outcome_comment_id), (b.bot_record_source_comment_id)
      ) AS v(id)
     WHERE v.id IS NOT NULL AND v.id <> ''
    UNION
    -- Extracted predictions keep their evidence ids too.
    SELECT DISTINCT regexp_replace(v.id, '^t[0-9]_', '') AS id
      FROM bets b
      CROSS JOIN LATERAL (VALUES (b.reddit_comment_id), (b.reddit_post_id)) AS v(id)
     WHERE v.id IS NOT NULL AND v.id <> ''`);
  return rows.map((r) => r.id);
}

async function avgRowBytes(
  table: "social_posts" | "social_comments" | "market_data_jobs" | "market_candles" | "reddit_coverage_intervals",
): Promise<number | null> {
  const rows = await prisma.$queryRaw<{ bytes: number | null }[]>(Prisma.sql`
    SELECT (pg_total_relation_size(c.oid)::float8 / NULLIF(GREATEST(c.reltuples, 1), 0))::float8 AS bytes
      FROM pg_class c WHERE c.relname = ${table} AND c.relkind = 'r'`);
  const value = rows[0]?.bytes;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function socialTable(params: {
  table: "social_posts" | "social_comments";
  cutoff: Date;
  preserved: string[];
  dryRun: boolean;
  batchSize: number;
  maxBatches: number;
}): Promise<RetentionTableReport> {
  const t = Prisma.raw(params.table);
  const keep = params.preserved.length > 0 ? params.preserved : ["__none__"];
  // The banbet bot's own messages are kept by author (comments only).
  const botClause =
    params.table === "social_comments"
      ? Prisma.sql`AND (x.author_hash IS DISTINCT FROM ${BANBET_BOT_AUTHOR_HASH})`
      : Prisma.empty;
  const eligible = Prisma.sql`
    x.posted_at < ${params.cutoff}
    AND x.external_id <> ALL(${keep}::text[])
    AND regexp_replace(coalesce(x.reddit_id, ''), '^t[0-9]_', '') <> ALL(${keep}::text[])
    ${botClause}`;

  const [counts] = await prisma.$queryRaw<{ eligible: number; old: number }[]>(Prisma.sql`
    SELECT count(*) FILTER (WHERE ${eligible})::int AS eligible,
           count(*)::int AS old
      FROM ${t} x
     WHERE x.posted_at < ${params.cutoff}`);
  const eligibleRows = Number(counts?.eligible ?? 0);
  const preservedRows = Number(counts?.old ?? 0) - eligibleRows;
  const width = await avgRowBytes(params.table).catch(() => null);

  let deleted = 0;
  let batches = 0;
  if (!params.dryRun) {
    while (batches < params.maxBatches) {
      const n = await prisma.$executeRaw(Prisma.sql`
        DELETE FROM ${t} WHERE id IN (
          SELECT x.id FROM ${t} x WHERE ${eligible}
           ORDER BY x.posted_at ASC LIMIT ${params.batchSize}
        )`);
      batches += 1;
      deleted += n;
      if (n < params.batchSize) break;
    }
  }

  return {
    table: params.table,
    cutoff: params.cutoff.toISOString(),
    eligibleRows,
    preservedRows,
    deletedRows: deleted,
    estimatedBytes: width !== null ? Math.round(width * eligibleRows) : null,
    batches,
  };
}

async function marketTable(params: {
  table: "market_data_jobs" | "market_candles" | "reddit_coverage_intervals";
  cutoff: Date;
  dryRun: boolean;
  batchSize: number;
  maxBatches: number;
}): Promise<RetentionTableReport> {
  // market_data_jobs: only finished work (DONE/FAILED) by its last update.
  // market_candles: only 1-minute bars by their bar time; daily bars are kept.
  // reddit_coverage_intervals: one row per sync; a range that ended before the
  // Reddit cutoff describes content retention has already removed.
  const where =
    params.table === "market_data_jobs"
      ? Prisma.sql`x.status IN ('DONE','FAILED') AND x.updated_at < ${params.cutoff}`
      : params.table === "reddit_coverage_intervals"
        ? // Gap records (missing/partial) outlive raw content: they are what
          // recovery planning and freshness audits need. Kept COVERAGE_GAP_DAYS.
          Prisma.sql`x.end_at < ${params.cutoff} AND (x.status = 'complete' OR x.end_at < ${new Date(params.cutoff.getTime() - COVERAGE_GAP_DAYS * 86_400_000)})`
        : Prisma.sql`x."interval" = '1m' AND x."timestamp" < ${params.cutoff} AND NOT ${OPEN_BET_EVIDENCE}`;
  const key = params.table === "market_candles" ? Prisma.raw("ctid") : Prisma.raw("id");
  const t = Prisma.raw(params.table);
  const [counts] = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM ${t} x WHERE ${where}`);
  const eligibleRows = Number(counts?.n ?? 0);
  const preservedRows =
    params.table === "market_candles"
      ? Number(
          (
            await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
              SELECT count(*)::int AS n FROM market_candles x
               WHERE x."interval" = '1m' AND x."timestamp" < ${params.cutoff} AND ${OPEN_BET_EVIDENCE}`)
          )[0]?.n ?? 0,
        )
      : 0;
  const width = await avgRowBytes(params.table).catch(() => null);
  let deleted = 0;
  let batches = 0;
  if (!params.dryRun) {
    while (batches < params.maxBatches) {
      const n = await prisma.$executeRaw(Prisma.sql`
        DELETE FROM ${t} WHERE ${key} IN (SELECT x.${key} FROM ${t} x WHERE ${where} LIMIT ${params.batchSize})`);
      batches += 1;
      deleted += n;
      if (n < params.batchSize) break;
    }
  }
  return {
    table: params.table,
    cutoff: params.cutoff.toISOString(),
    eligibleRows,
    preservedRows,
    deletedRows: deleted,
    estimatedBytes: width !== null ? Math.round(width * eligibleRows) : null,
    batches,
  };
}

export async function runDataRetention(options: { now?: Date; forceDryRun?: boolean } = {}): Promise<RetentionReport> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const config = getRedditSourcesConfig().retention;
  const dryRun = options.forceDryRun === true || !config.enabled;
  const marketDryRun = options.forceDryRun === true || !env.MARKET_RETENTION_ENABLED;
  const cutoff = new Date(now.getTime() - config.days * 86_400_000);
  const preserved = await competitiveRedditIds();

  const tables: RetentionTableReport[] = [];
  for (const table of ["social_comments", "social_posts"] as const) {
    tables.push(
      await socialTable({ table, cutoff, preserved, dryRun, batchSize: config.batchSize, maxBatches: config.maxBatches }),
    );
  }
  tables.push(
    await marketTable({
      table: "reddit_coverage_intervals",
      cutoff,
      dryRun,
      batchSize: config.batchSize,
      maxBatches: config.maxBatches,
    }),
  );
  tables.push(
    await marketTable({
      table: "market_data_jobs",
      cutoff: new Date(now.getTime() - env.MARKET_DATA_JOBS_RETENTION_DAYS * 86_400_000),
      dryRun: marketDryRun,
      batchSize: config.batchSize,
      maxBatches: config.maxBatches,
    }),
    await marketTable({
      table: "market_candles",
      cutoff: new Date(now.getTime() - env.MARKET_CANDLES_1M_RETENTION_DAYS * 86_400_000),
      dryRun: marketDryRun,
      batchSize: config.batchSize,
      maxBatches: config.maxBatches,
    }),
  );

  return { dryRun, marketDryRun, retentionDays: config.days, tables, durationMs: Date.now() - started };
}
