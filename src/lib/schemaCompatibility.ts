import { readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * IS THIS DATABASE THE SCHEMA THIS BUILD WAS WRITTEN FOR?
 *
 * Why it exists (2026-12-30): `main` was merged and auto-deployed while the
 * production database still lacked four migrations. Nothing refused to start:
 * the worker ran every job against tables that did not exist (QUOTE jobs failed
 * for hours, quotes stopped updating at 22:18Z) and every API read of a full
 * Banbet row asked Postgres for a column that did not exist. A deploy that is
 * ahead of its database must be refused before it serves or schedules anything.
 *
 * Two independent checks, both read-only:
 *
 *   1. MIGRATION HISTORY — every migration this build ships must be recorded in
 *      `_prisma_migrations` as finished and not rolled back, and no migration
 *      may be in Prisma's failed state (started, never finished, not rolled
 *      back: `prisma migrate deploy` refuses to continue past one).
 *      A database AHEAD of the build (a code rollback after a migration) is
 *      compatible: only the build's own migrations are required.
 *   2. REQUIRED OBJECTS — the tables, columns and indexes the code queries
 *      directly. This catches a history that says "applied" when the objects
 *      are not there (a hand-edited `_prisma_migrations`), and it is the whole
 *      check for a database built without Prisma's history table (the
 *      disposable integration database), which production never is.
 *
 * Nothing here migrates, repairs or writes. Applying migrations is an operator
 * step (docs/DATA_INFRASTRUCTURE.md §7), never a side effect of booting.
 */

/** The newest migration this build requires. A unit test keeps it equal to the newest folder. */
export const REQUIRED_SCHEMA_VERSION = "20261230180000_banbet_outcome_permalink";

/**
 * Objects the code reads or writes directly that older production schemas
 * lacked. A unit test checks each one is created by a shipped migration.
 */
export const REQUIRED_SCHEMA_OBJECTS = Object.freeze({
  tables: [
    "cache_versions",
    "market_data_coverage",
    "reddit_coverage_intervals",
    "reddit_provider_spend",
    "reddit_recovery_jobs",
  ],
  columns: [
    ["wsb_banbets", "outcome_url"],
    ["reddit_ingestion_cursors", "circuit_state"],
    ["reddit_ingestion_cursors", "consecutive_successes"],
  ] as ReadonlyArray<readonly [string, string]>,
  indexes: [
    "market_data_coverage_lookup_idx",
    "social_posts_canonical_reddit_id_uniq",
    "social_comments_canonical_reddit_id_uniq",
  ],
});

/** The narrow query surface the check needs: a Prisma client adapter, or a fake in tests. */
export interface SchemaQuery {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface SchemaCompatibility {
  compatible: boolean;
  checkedAt: string;
  /** Newest finished migration recorded in the database, or null. */
  schemaVersion: string | null;
  requiredVersion: string;
  migrationHistory: "present" | "absent";
  missingMigrations: string[];
  failedMigrations: string[];
  missingTables: string[];
  missingColumns: string[];
  missingIndexes: string[];
}

/** Root of the repository (or image) this module was loaded from: src/lib or dist/lib → ../.. */
function moduleRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/**
 * Names of the migrations shipped next to this build, oldest first, or null
 * when the folder is not present (the Docker runtime image copies only dist/).
 * Without the folder the check falls back to REQUIRED_SCHEMA_VERSION.
 */
export function shippedMigrations(root: string = moduleRoot()): string[] | null {
  const dir = path.join(root, "prisma", "migrations");
  if (!existsSync(dir)) return null;
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(path.join(dir, d.name, "migration.sql")))
      .map((d) => d.name)
      .sort();
  } catch {
    return null;
  }
}

/** The migrations a database must have applied for this build, oldest first. */
export function requiredMigrations(shipped: string[] | null = shippedMigrations()): string[] {
  if (!shipped || shipped.length === 0) return [REQUIRED_SCHEMA_VERSION];
  // Never require less than the declared version, even from a stale folder.
  return shipped.includes(REQUIRED_SCHEMA_VERSION) ? shipped : [...shipped, REQUIRED_SCHEMA_VERSION].sort();
}

export interface CheckOptions {
  required?: string[];
  /**
   * When true a database without `_prisma_migrations` is incompatible. On in
   * production, where the history table always exists; off for databases
   * built from the SQL files directly (the disposable integration database).
   */
  requireHistory: boolean;
  now?: () => Date;
}

type HistoryRow = { migration_name: string; finished: boolean; rolled_back: boolean };

/** Read-only. Throws only when the database cannot be queried at all. */
export async function checkSchemaCompatibility(
  db: SchemaQuery,
  options: CheckOptions,
): Promise<SchemaCompatibility> {
  const required = options.required ?? requiredMigrations();
  const [{ present }] = await db.query<{ present: boolean }>(
    `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`,
  );

  let schemaVersion: string | null = null;
  let missingMigrations: string[] = [];
  let failedMigrations: string[] = [];
  if (present) {
    const rows = await db.query<HistoryRow>(
      `SELECT migration_name,
              finished_at IS NOT NULL AS finished,
              rolled_back_at IS NOT NULL AS rolled_back
         FROM _prisma_migrations`,
    );
    const applied = new Set(rows.filter((r) => r.finished && !r.rolled_back).map((r) => r.migration_name));
    failedMigrations = [
      ...new Set(rows.filter((r) => !r.finished && !r.rolled_back).map((r) => r.migration_name)),
    ].sort();
    missingMigrations = required.filter((name) => !applied.has(name));
    schemaVersion = [...applied].sort().at(-1) ?? null;
  } else if (options.requireHistory) {
    missingMigrations = [...required];
  }

  const objects = REQUIRED_SCHEMA_OBJECTS;
  const tableRows = await db.query<{ name: string; present: boolean }>(
    `SELECT t AS name, to_regclass('public.' || quote_ident(t)) IS NOT NULL AS present
       FROM unnest($1::text[]) AS t`,
    [objects.tables],
  );
  const missingTables = tableRows.filter((r) => !r.present).map((r) => r.name);

  // pg_catalog, not information_schema: information_schema.columns lists only
  // the columns of tables the current role holds a privilege on, so the CI
  // release gate's read-only role (SELECT on _prisma_migrations only) would see
  // every column as missing. The owner role the services use sees the same rows
  // either way.
  const columnRows = await db.query<{ table_name: string; column_name: string }>(
    `SELECT c.relname AS table_name, a.attname AS column_name
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN unnest($1::text[], $2::text[]) AS w(t, col) ON w.t = c.relname AND w.col = a.attname
      WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped`,
    [objects.columns.map(([t]) => t), objects.columns.map(([, c]) => c)],
  );
  const foundColumns = new Set(columnRows.map((r) => `${r.table_name}.${r.column_name}`));
  const missingColumns = objects.columns.map(([t, c]) => `${t}.${c}`).filter((k) => !foundColumns.has(k));

  const indexRows = await db.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
    [objects.indexes],
  );
  const foundIndexes = new Set(indexRows.map((r) => r.indexname));
  const missingIndexes = objects.indexes.filter((i) => !foundIndexes.has(i));

  const compatible =
    missingMigrations.length === 0 &&
    failedMigrations.length === 0 &&
    missingTables.length === 0 &&
    missingColumns.length === 0 &&
    missingIndexes.length === 0;

  return {
    compatible,
    checkedAt: (options.now ?? (() => new Date()))().toISOString(),
    schemaVersion,
    requiredVersion: required.at(-1) ?? REQUIRED_SCHEMA_VERSION,
    migrationHistory: present ? "present" : "absent",
    missingMigrations,
    failedMigrations,
    missingTables,
    missingColumns,
    missingIndexes,
  };
}

/** One log line naming what is missing. Object and migration names only; never a URL. */
export function describeIncompatibility(result: SchemaCompatibility): string {
  const parts: string[] = [];
  if (result.missingMigrations.length) parts.push(`missing migrations: ${result.missingMigrations.join(", ")}`);
  if (result.failedMigrations.length) parts.push(`FAILED migrations: ${result.failedMigrations.join(", ")}`);
  if (result.missingTables.length) parts.push(`missing tables: ${result.missingTables.join(", ")}`);
  if (result.missingColumns.length) parts.push(`missing columns: ${result.missingColumns.join(", ")}`);
  if (result.missingIndexes.length) parts.push(`missing indexes: ${result.missingIndexes.join(", ")}`);
  return (
    `database schema is ${result.schemaVersion ?? "unversioned"}, this build requires ${result.requiredVersion}` +
    (parts.length ? ` — ${parts.join("; ")}` : "")
  );
}
