import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { shippedMigrations, type SchemaCompatibility, type SchemaQuery } from "./schemaCompatibility.js";

/**
 * MAY THIS COMMIT BE DEPLOYED TO PRODUCTION? — the logic of CI's
 * "Database Compatibility Check" (scripts/check-production-schema.mjs runs it;
 * docs/RELEASE.md, "Database Compatibility Check").
 *
 * The runtime gate (schemaGate.ts) protects a process that is already
 * deploying: the API answers 503 and the worker refuses to start. This is the
 * layer in front of it: the Render deploy hooks are never called unless the
 * production database already has everything this commit needs. Both layers
 * share checkSchemaCompatibility (the build's migrations, failed migrations,
 * the objects the code queries directly); this module adds what only a
 * release decision needs:
 *
 *   history   migrations recorded in production but absent from this commit
 *             (divergent), and checksums that match no form of the file
 *   catalog   every relation, column (type, nullability, default), index,
 *             constraint, function, trigger and extension the commit's
 *             migrations create, compared with production's catalog. The
 *             expected side comes from a throwaway database built from the same
 *             migration files; production may have MORE (Supabase's own
 *             objects, a migration applied ahead), never less or different.
 *   role      the credential must not be able to write or run DDL
 *
 * Everything here is a pure function over query results, or a read-only
 * catalog query. Nothing migrates, repairs or writes; an unknown answer is a
 * blocked deploy (evaluateRelease).
 */

// ── Migration history ────────────────────────────────────────────────────────

export interface LocalMigration {
  name: string;
  /**
   * sha256 of migration.sql as Prisma records it, in each form the same SQL can
   * take on disk: the bytes as checked out, LF and CRLF. Prisma hashes the file
   * exactly as it finds it, so a migration applied from a Windows checkout
   * (core.autocrlf) records the CRLF hash while CI checks out LF.
   */
  checksums: readonly string[];
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** The commit's migrations, oldest first. Throws when the folder is missing or empty. */
export function localMigrations(root: string): LocalMigration[] {
  const names = shippedMigrations(root);
  if (!names || names.length === 0) throw new Error("no migrations found under prisma/migrations");
  return names.map((name) => {
    const raw = readFileSync(path.join(root, "prisma", "migrations", name, "migration.sql"));
    const lf = raw.toString("utf8").replace(/\r\n/g, "\n");
    return { name, checksums: [...new Set([sha256(raw), sha256(lf), sha256(lf.replace(/\n/g, "\r\n"))])] };
  });
}

export interface HistoryRow {
  migration_name: string;
  checksum: string | null;
  finished: boolean;
  rolled_back: boolean;
}

/** Every row of Prisma's history table. Read-only. */
export const HISTORY_SQL = `SELECT migration_name, checksum,
       finished_at IS NOT NULL AS finished,
       rolled_back_at IS NOT NULL AS rolled_back
  FROM public._prisma_migrations`;

export const HISTORY_PRESENT_SQL = `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`;

export interface HistoryComparison {
  /** Rows the role could read. 0 with the table present means it cannot read them (row-level security). */
  rows: number;
  applied: number;
  /** In this commit, not applied (never run, or rolled back). Oldest first. */
  pending: string[];
  /** Started and never finished, not rolled back: `prisma migrate deploy` refuses to continue past one. */
  failed: string[];
  /** Applied in production, absent from this commit. */
  divergent: string[];
  /** Applied, but the recorded checksum matches no form of this commit's file. Reported, not blocking. */
  checksumDifferences: string[];
}

export function compareMigrationHistory(local: readonly LocalMigration[], rows: readonly HistoryRow[]): HistoryComparison {
  const appliedRows = rows.filter((r) => r.finished && !r.rolled_back);
  const applied = new Set(appliedRows.map((r) => r.migration_name));
  const localNames = new Set(local.map((m) => m.name));
  return {
    rows: rows.length,
    applied: applied.size,
    pending: local.filter((m) => !applied.has(m.name)).map((m) => m.name),
    failed: [...new Set(rows.filter((r) => !r.finished && !r.rolled_back).map((r) => r.migration_name))].sort(),
    divergent: [...applied].filter((name) => !localNames.has(name)).sort(),
    checksumDifferences: local
      .filter((m) => applied.has(m.name))
      .filter((m) => !appliedRows.some((r) => r.migration_name === m.name && r.checksum !== null && m.checksums.includes(r.checksum)))
      .map((m) => m.name),
  };
}

// ── Catalog ──────────────────────────────────────────────────────────────────

export const CATALOG_KINDS = ["relations", "columns", "indexes", "constraints", "functions", "triggers", "extensions"] as const;
export type CatalogKind = (typeof CATALOG_KINDS)[number];
export type CatalogRow = Record<string, string | boolean | null>;
export type SchemaCatalog = Record<CatalogKind, CatalogRow[]>;

/** Objects that belong to an extension (pg_trgm's functions, …) are the extension's, compared by name only. */
const NOT_EXTENSION_MEMBER = (oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = ${oid} AND d.deptype = 'e')`;

/**
 * Schema `public` only, pg_catalog only: visible to any role, whatever its
 * table privileges, and stable across PostgreSQL 16 and 17 (checked: a
 * postgres:16 database built from the 33 migrations production had applied
 * on 2027-01-01 matched production's 17.6 catalog on every row and field).
 * Definitions come from pg_get_*def, which schema-qualify only what is not on
 * the search_path — readSchemaCatalog pins it to `public`. Ordered, so reports
 * list differences the same way every time.
 */
export const CATALOG_QUERIES: Record<CatalogKind, string> = {
  relations: `SELECT c.relname AS name, c.relkind::text AS kind
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S') AND ${NOT_EXTENSION_MEMBER("c.oid")}
     ORDER BY c.relname`,
  columns: `SELECT c.relname AS tbl, a.attname AS col, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null, a.atthasdef AS has_default
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped
       AND ${NOT_EXTENSION_MEMBER("c.oid")}
     ORDER BY c.relname, a.attnum`,
  indexes: `SELECT ic.relname AS name, tc.relname AS tbl, i.indisunique AS uniq, i.indisprimary AS prim,
           pg_catalog.pg_get_indexdef(i.indexrelid) AS def
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
      JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
     WHERE n.nspname = 'public'
     ORDER BY ic.relname`,
  constraints: `SELECT con.conname AS name, cl.relname AS tbl, con.contype::text AS type,
           pg_catalog.pg_get_constraintdef(con.oid) AS def
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cl ON cl.oid = con.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = cl.relnamespace
     WHERE n.nspname = 'public' AND con.contype IN ('p','u','f','c','x')
     ORDER BY cl.relname, con.conname`,
  functions: `SELECT p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')' AS name
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND ${NOT_EXTENSION_MEMBER("p.oid")}
     ORDER BY 1`,
  triggers: `SELECT t.tgname AS name, c.relname AS tbl
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
     ORDER BY c.relname, t.tgname`,
  extensions: `SELECT extname AS name FROM pg_catalog.pg_extension ORDER BY extname`,
};

const CATALOG_KEY: Record<CatalogKind, (r: CatalogRow) => string> = {
  relations: (r) => String(r.name),
  columns: (r) => `${r.tbl}.${r.col}`,
  indexes: (r) => String(r.name),
  constraints: (r) => `${r.tbl}.${r.name}`,
  functions: (r) => String(r.name),
  triggers: (r) => `${r.tbl}.${r.name}`,
  extensions: (r) => String(r.name),
};

/**
 * The public schema's catalog. Call inside a transaction: it pins search_path
 * with SET LOCAL so definitions render the same way on every database.
 */
export async function readSchemaCatalog(db: SchemaQuery): Promise<SchemaCatalog> {
  await db.query(`SELECT pg_catalog.set_config('search_path', 'public', true)`);
  const catalog = {} as SchemaCatalog;
  for (const kind of CATALOG_KINDS) catalog[kind] = await db.query<CatalogRow>(CATALOG_QUERIES[kind]);
  return catalog;
}

export interface CatalogDifference {
  kind: CatalogKind;
  /** `table.column`, an index name, `table.constraint`, … */
  object: string;
  problem: "missing" | "different";
  /** For "different": the fields that differ (type, not_null, def, …). */
  fields?: string[];
}

/** Everything `expected` has that `actual` lacks or defines differently. Extra objects in `actual` are fine. */
export function compareSchemaCatalog(expected: SchemaCatalog, actual: SchemaCatalog): CatalogDifference[] {
  const differences: CatalogDifference[] = [];
  for (const kind of CATALOG_KINDS) {
    const key = CATALOG_KEY[kind];
    const present = new Map((actual[kind] ?? []).map((row) => [key(row), row]));
    for (const want of expected[kind] ?? []) {
      const object = key(want);
      const have = present.get(object);
      if (!have) {
        differences.push({ kind, object, problem: "missing" });
        continue;
      }
      const fields = Object.keys(want).filter((field) => want[field] !== have[field]);
      if (fields.length > 0) differences.push({ kind, object, problem: "different", fields });
    }
  }
  return differences;
}

/** Row counts per kind, for the report. */
export function catalogSize(catalog: SchemaCatalog): Record<CatalogKind, number> {
  return Object.fromEntries(CATALOG_KINDS.map((k) => [k, catalog[k]?.length ?? 0])) as Record<CatalogKind, number>;
}

// ── The credential ───────────────────────────────────────────────────────────

export interface PrivilegeAudit {
  role: string;
  superuser: boolean;
  create_role: boolean;
  create_db: boolean;
  replication: boolean;
  bypass_rls: boolean;
  /** CREATE on the database (new schemas). */
  create_schema: boolean;
  create_in_public: boolean;
  /** Relations in `public` the role owns or may INSERT, UPDATE, DELETE or TRUNCATE. */
  writable_relations: number;
  /** Relations in `public` the role may SELECT (the minimum is 1: _prisma_migrations). */
  readable_relations: number;
  transaction_read_only: string;
}

/** What the connected role could do, from the catalog. Read-only. */
export const PRIVILEGE_AUDIT_SQL = `SELECT r.rolname AS role,
       r.rolsuper AS superuser, r.rolcreaterole AS create_role, r.rolcreatedb AS create_db,
       r.rolreplication AS replication, r.rolbypassrls AS bypass_rls,
       has_database_privilege(current_database(), 'CREATE') AS create_schema,
       has_schema_privilege('public', 'CREATE') AS create_in_public,
       (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
           AND (pg_catalog.pg_has_role(r.oid, c.relowner, 'USAGE')
                OR has_table_privilege(r.oid, c.oid, 'INSERT') OR has_table_privilege(r.oid, c.oid, 'UPDATE')
                OR has_table_privilege(r.oid, c.oid, 'DELETE') OR has_table_privilege(r.oid, c.oid, 'TRUNCATE'))
       ) AS writable_relations,
       (SELECT count(*)::int FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f') AND has_table_privilege(r.oid, c.oid, 'SELECT')
       ) AS readable_relations,
       current_setting('transaction_read_only') AS transaction_read_only
  FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;

/** Reasons the credential is not the dedicated read-only role: each one blocks. */
export function privilegeViolations(audit: PrivilegeAudit): string[] {
  const out: string[] = [];
  if (audit.transaction_read_only !== "on") out.push("the check's transaction is not read-only");
  if (audit.superuser) out.push("the role is a superuser");
  if (audit.create_role) out.push("the role can create roles");
  if (audit.create_db) out.push("the role can create databases");
  if (audit.replication) out.push("the role has REPLICATION");
  if (audit.create_in_public) out.push("the role can create objects in schema public");
  if (audit.writable_relations > 0) out.push(`the role can write to or owns ${audit.writable_relations} relation(s) in schema public`);
  return out;
}

/** Broader than needed but not a write path: reported as warnings. */
export function privilegeWarnings(audit: PrivilegeAudit): string[] {
  const out: string[] = [];
  if (audit.bypass_rls) out.push("the role has BYPASSRLS; a SELECT policy on _prisma_migrations is the narrower grant");
  if (audit.create_schema) out.push("the role can create schemas in the database (CREATE on the database, possibly through PUBLIC)");
  if (audit.readable_relations > 1) {
    out.push(`the role can read ${audit.readable_relations} relations in schema public; it needs only _prisma_migrations`);
  }
  return out;
}

/**
 * The dedicated role, for an operator to run ONCE on production with separate
 * approval (docs/RELEASE.md). Never run by CI. The integration test runs this
 * exact SQL on a throwaway database, so the documented grants are the tested
 * ones. `password` must be generated, never committed.
 *
 * Why a policy: 0_init turns row-level security on for every table in
 * `public`, _prisma_migrations included, with no policy; a role that does not
 * own the table sees zero rows of it. The policy lets this role, and only this
 * role, read it; nothing else changes for anyone.
 */
export function checkerRoleSql(role: string, password: string, database = "postgres"): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error("role must be a plain lower-case identifier");
  if (!/^[A-Za-z0-9_\-.~]{16,}$/.test(password)) throw new Error("password must be 16+ URL-safe characters");
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(database)) throw new Error("database must be a plain lower-case identifier");
  return `CREATE ROLE ${role} WITH LOGIN PASSWORD '${password}'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
ALTER ROLE ${role} SET default_transaction_read_only = on;
ALTER ROLE ${role} SET statement_timeout = '30s';
ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '60s';
GRANT CONNECT ON DATABASE ${database} TO ${role};
GRANT USAGE ON SCHEMA public TO ${role};
GRANT SELECT ON TABLE public._prisma_migrations TO ${role};
CREATE POLICY ${role}_read_migration_history ON public._prisma_migrations
  FOR SELECT TO ${role} USING (true);`;
}

// ── The verdict ──────────────────────────────────────────────────────────────

export type BlockerCode =
  | "missing_credentials"
  | "invalid_credentials"
  | "expected_schema_unavailable"
  | "connection_failed"
  | "authentication_failed"
  | "tls_failed"
  | "timeout"
  | "permission_denied"
  | "unexpected_error"
  | "not_read_only"
  | "history_missing"
  | "history_unreadable"
  | "pending_migrations"
  | "failed_migrations"
  | "divergent_history"
  | "missing_required_objects"
  | "schema_mismatch"
  | "prisma_status_not_up_to_date"
  | "incomplete";

export interface Blocker {
  code: BlockerCode;
  detail: string;
}

export interface ReleaseEvidence {
  privileges: PrivilegeAudit;
  historyPresent: boolean;
  history: HistoryComparison;
  compatibility: SchemaCompatibility;
  catalogDifferences: CatalogDifference[];
  /** `prisma migrate status` exit code (0 = up to date), null when it did not finish. */
  prismaExitCode: number | null;
}

const list = (names: readonly string[], max = 12): string =>
  names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;

/**
 * Every reason this evidence blocks a deploy; empty only when production has
 * everything the commit needs. Evidence is only ever complete here: a check
 * that could not finish never reaches this function (the caller records
 * "incomplete", "timeout", a connection code, …), so an unknown result cannot
 * come out empty.
 */
export function evaluateRelease(e: ReleaseEvidence): Blocker[] {
  const blockers: Blocker[] = [];
  const violations = privilegeViolations(e.privileges);
  if (violations.length > 0) {
    blockers.push({
      code: "not_read_only",
      detail: `the credential is not the dedicated read-only role: ${violations.join("; ")}`,
    });
  }
  if (!e.historyPresent) {
    blockers.push({ code: "history_missing", detail: "public._prisma_migrations does not exist" });
  } else if (e.history.rows === 0) {
    blockers.push({
      code: "history_unreadable",
      detail:
        "the role reads 0 rows of _prisma_migrations: row-level security hides them " +
        "(add the SELECT policy, docs/RELEASE.md) or the history is empty",
    });
  }
  const pending = [...new Set([...e.history.pending, ...e.compatibility.missingMigrations])].sort();
  if (e.historyPresent && e.history.rows > 0 && pending.length > 0) {
    blockers.push({ code: "pending_migrations", detail: `${pending.length} pending: ${list(pending)}` });
  }
  const failed = [...new Set([...e.history.failed, ...e.compatibility.failedMigrations])].sort();
  if (failed.length > 0) blockers.push({ code: "failed_migrations", detail: `failed or unfinished: ${list(failed)}` });
  if (e.history.divergent.length > 0) {
    blockers.push({
      code: "divergent_history",
      detail: `applied in production but not in this commit: ${list(e.history.divergent)}`,
    });
  }
  const objects = [
    ...e.compatibility.missingTables.map((t) => `table ${t}`),
    ...e.compatibility.missingColumns.map((c) => `column ${c}`),
    ...e.compatibility.missingIndexes.map((i) => `index ${i}`),
  ];
  if (objects.length > 0) blockers.push({ code: "missing_required_objects", detail: list(objects) });
  if (e.catalogDifferences.length > 0) {
    const shown = e.catalogDifferences.map(
      (d) => `${d.problem} ${d.kind.replace(/s$/, "")} ${d.object}${d.fields ? ` (${d.fields.join(", ")})` : ""}`,
    );
    blockers.push({ code: "schema_mismatch", detail: `${e.catalogDifferences.length} difference(s): ${list(shown, 8)}` });
  }
  if (e.prismaExitCode !== 0) {
    blockers.push({
      code: "prisma_status_not_up_to_date",
      detail:
        e.prismaExitCode === null
          ? "prisma migrate status did not finish"
          : `prisma migrate status exited ${e.prismaExitCode} (not up to date, or it could not read the history)`,
    });
  }
  return blockers;
}
