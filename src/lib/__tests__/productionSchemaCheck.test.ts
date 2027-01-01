import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";

import {
  checkerRoleSql,
  compareMigrationHistory,
  compareSchemaCatalog,
  evaluateRelease,
  localMigrations,
  privilegeViolations,
  privilegeWarnings,
  type HistoryRow,
  type LocalMigration,
  type PrivilegeAudit,
  type ReleaseEvidence,
  type SchemaCatalog,
} from "../productionSchemaCheck.js";
import type { SchemaCompatibility } from "../schemaCompatibility.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const LOCAL: LocalMigration[] = ["0_init", "20260101000000_a", "20260102000000_b", "20260103000000_c"].map((name) => ({
  name,
  checksums: [sha(name)],
}));
const row = (name: string, over: Partial<HistoryRow> = {}): HistoryRow => ({
  migration_name: name,
  checksum: sha(name),
  finished: true,
  rolled_back: false,
  ...over,
});
const ALL_APPLIED = LOCAL.map((m) => row(m.name));

describe("localMigrations", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "schema-check-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("accepts the checksum of the file as checked out, as LF and as CRLF", () => {
    const sql = "CREATE TABLE a (id int);\r\nCREATE INDEX a_idx ON a (id);\r\n";
    mkdirSync(path.join(dir, "prisma", "migrations", "20260101000000_a"), { recursive: true });
    writeFileSync(path.join(dir, "prisma", "migrations", "20260101000000_a", "migration.sql"), sql);
    const [m] = localMigrations(dir);
    assert.equal(m.name, "20260101000000_a");
    const lf = sql.replace(/\r\n/g, "\n");
    assert.deepEqual([...m.checksums].sort(), [sha(sql), sha(lf)].sort(), "raw (= CRLF here) and LF");
  });

  it("throws when there are no migrations", () => {
    assert.throws(() => localMigrations(path.join(dir, "nowhere")), /no migrations/);
  });
});

describe("compareMigrationHistory", () => {
  it("everything applied, nothing extra: no finding", () => {
    const h = compareMigrationHistory(LOCAL, ALL_APPLIED);
    assert.deepEqual(
      { pending: h.pending, failed: h.failed, divergent: h.divergent, checksums: h.checksumDifferences, applied: h.applied },
      { pending: [], failed: [], divergent: [], checksums: [], applied: 4 },
    );
  });

  it("one and several pending migrations, oldest first", () => {
    assert.deepEqual(compareMigrationHistory(LOCAL, ALL_APPLIED.slice(0, 3)).pending, ["20260103000000_c"]);
    assert.deepEqual(compareMigrationHistory(LOCAL, ALL_APPLIED.slice(0, 1)).pending, [
      "20260101000000_a",
      "20260102000000_b",
      "20260103000000_c",
    ]);
  });

  it("a started, unfinished migration is failed and still pending", () => {
    const h = compareMigrationHistory(LOCAL, [...ALL_APPLIED.slice(0, 3), row("20260103000000_c", { finished: false })]);
    assert.deepEqual(h.failed, ["20260103000000_c"]);
    assert.deepEqual(h.pending, ["20260103000000_c"]);
  });

  it("a rolled-back migration is pending, not failed; one re-applied after its rollback is applied", () => {
    const rolledBack = row("20260103000000_c", { finished: false, rolled_back: true });
    assert.deepEqual(compareMigrationHistory(LOCAL, [...ALL_APPLIED.slice(0, 3), rolledBack]).pending, ["20260103000000_c"]);
    const h = compareMigrationHistory(LOCAL, [...ALL_APPLIED, rolledBack]);
    assert.deepEqual([h.pending, h.failed], [[], []]);
  });

  it("a migration recorded in production but absent from the commit is divergent", () => {
    const h = compareMigrationHistory(LOCAL, [...ALL_APPLIED, row("20270101000000_elsewhere")]);
    assert.deepEqual(h.divergent, ["20270101000000_elsewhere"]);
    assert.deepEqual(h.pending, []);
  });

  it("a checksum that matches no form of the file is reported", () => {
    const h = compareMigrationHistory(LOCAL, [...ALL_APPLIED.slice(0, 3), row("20260103000000_c", { checksum: sha("edited") })]);
    assert.deepEqual(h.checksumDifferences, ["20260103000000_c"]);
    assert.deepEqual(h.pending, []);
  });

  it("an unreadable history (row-level security) shows as zero rows, every migration pending", () => {
    const h = compareMigrationHistory(LOCAL, []);
    assert.equal(h.rows, 0);
    assert.equal(h.pending.length, 4);
  });
});

const CATALOG: SchemaCatalog = {
  relations: [{ name: "wsb_banbets", kind: "r" }, { name: "cache_versions", kind: "r" }],
  columns: [
    { tbl: "wsb_banbets", col: "id", type: "bigint", not_null: true, has_default: true },
    { tbl: "wsb_banbets", col: "outcome_url", type: "text", not_null: false, has_default: false },
  ],
  indexes: [{ name: "wsb_banbets_pkey", tbl: "wsb_banbets", uniq: true, prim: true, def: "CREATE UNIQUE INDEX …" }],
  constraints: [{ name: "wsb_banbets_pkey", tbl: "wsb_banbets", type: "p", def: "PRIMARY KEY (id)" }],
  functions: [{ name: "touch_updated_at()" }],
  triggers: [{ name: "wsb_banbets_touch", tbl: "wsb_banbets" }],
  extensions: [{ name: "pgcrypto" }],
};
const clone = (c: SchemaCatalog): SchemaCatalog => JSON.parse(JSON.stringify(c));

describe("compareSchemaCatalog", () => {
  it("identical catalogs, and extra objects in production, are compatible", () => {
    const actual = clone(CATALOG);
    actual.relations.push({ name: "supabase_extra", kind: "r" });
    actual.extensions.push({ name: "pg_stat_statements" });
    assert.deepEqual(compareSchemaCatalog(CATALOG, actual), []);
  });

  it("names a missing table, column, index, constraint, function and trigger", () => {
    const actual = clone(CATALOG);
    actual.relations = actual.relations.filter((r) => r.name !== "cache_versions");
    actual.columns = actual.columns.filter((c) => c.col !== "outcome_url");
    actual.indexes = [];
    actual.constraints = [];
    actual.functions = [];
    actual.triggers = [];
    const found = compareSchemaCatalog(CATALOG, actual).map((d) => `${d.problem} ${d.kind} ${d.object}`);
    assert.deepEqual(found, [
      "missing relations cache_versions",
      "missing columns wsb_banbets.outcome_url",
      "missing indexes wsb_banbets_pkey",
      "missing constraints wsb_banbets.wsb_banbets_pkey",
      "missing functions touch_updated_at()",
      "missing triggers wsb_banbets.wsb_banbets_touch",
    ]);
  });

  it("names the fields of an object defined differently (type, nullability, definition)", () => {
    const actual = clone(CATALOG);
    actual.columns[1] = { ...actual.columns[1], type: "character varying(50)", not_null: true };
    actual.constraints[0] = { ...actual.constraints[0], def: "PRIMARY KEY (id, other)" };
    assert.deepEqual(compareSchemaCatalog(CATALOG, actual), [
      { kind: "columns", object: "wsb_banbets.outcome_url", problem: "different", fields: ["type", "not_null"] },
      { kind: "constraints", object: "wsb_banbets.wsb_banbets_pkey", problem: "different", fields: ["def"] },
    ]);
  });
});

const READ_ONLY_ROLE: PrivilegeAudit = {
  role: "schema_checker",
  superuser: false,
  create_role: false,
  create_db: false,
  replication: false,
  bypass_rls: false,
  create_schema: false,
  create_in_public: false,
  writable_relations: 0,
  readable_relations: 1,
  transaction_read_only: "on",
};

describe("the credential", () => {
  it("the dedicated role passes with no warning", () => {
    assert.deepEqual(privilegeViolations(READ_ONLY_ROLE), []);
    assert.deepEqual(privilegeWarnings(READ_ONLY_ROLE), []);
  });

  it("any write or DDL path is a violation", () => {
    const owner = { ...READ_ONLY_ROLE, create_role: true, create_in_public: true, writable_relations: 113 };
    assert.equal(privilegeViolations(owner).length, 3);
    assert.match(privilegeViolations({ ...READ_ONLY_ROLE, superuser: true }).join(), /superuser/);
    assert.match(privilegeViolations({ ...READ_ONLY_ROLE, transaction_read_only: "off" }).join(), /not read-only/);
  });

  it("read access wider than the history table is a warning, not a violation", () => {
    const wide = { ...READ_ONLY_ROLE, bypass_rls: true, readable_relations: 40 };
    assert.deepEqual(privilegeViolations(wide), []);
    assert.equal(privilegeWarnings(wide).length, 2);
  });

  it("checkerRoleSql grants SELECT on the history table only, with a policy, and refuses unsafe input", () => {
    const sql = checkerRoleSql("schema_checker", "x".repeat(24));
    assert.match(sql, /GRANT SELECT ON TABLE public\._prisma_migrations TO schema_checker;/);
    assert.match(sql, /CREATE POLICY schema_checker_read_migration_history ON public\._prisma_migrations\s+FOR SELECT TO schema_checker USING \(true\);/);
    assert.match(sql, /default_transaction_read_only = on/);
    // \bBYPASSRLS does not match inside NOBYPASSRLS (no word boundary there).
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALL PRIVILEGES|BYPASSRLS)\b/);
    assert.throws(() => checkerRoleSql("x; drop table y", "x".repeat(24)));
    assert.throws(() => checkerRoleSql("schema_checker", "short"));
    assert.throws(() => checkerRoleSql("schema_checker", "quote'injection-xxxxxxxx"));
  });
});

const COMPATIBLE: SchemaCompatibility = {
  compatible: true,
  checkedAt: "2027-01-01T00:00:00.000Z",
  schemaVersion: "20260103000000_c",
  requiredVersion: "20260103000000_c",
  migrationHistory: "present",
  missingMigrations: [],
  failedMigrations: [],
  missingTables: [],
  missingColumns: [],
  missingIndexes: [],
};

function evidence(over: Partial<ReleaseEvidence> = {}): ReleaseEvidence {
  return {
    privileges: READ_ONLY_ROLE,
    historyPresent: true,
    history: compareMigrationHistory(LOCAL, ALL_APPLIED),
    compatibility: COMPATIBLE,
    catalogDifferences: [],
    prismaExitCode: 0,
    ...over,
  };
}
const codes = (e: ReleaseEvidence) => evaluateRelease(e).map((b) => b.code);

describe("evaluateRelease", () => {
  it("complete, compatible evidence: nothing blocks", () => {
    assert.deepEqual(evaluateRelease(evidence()), []);
  });

  it("pending migrations block and are named", () => {
    const blockers = evaluateRelease(
      evidence({
        history: compareMigrationHistory(LOCAL, ALL_APPLIED.slice(0, 2)),
        compatibility: { ...COMPATIBLE, compatible: false, missingMigrations: ["20260102000000_b", "20260103000000_c"] },
        prismaExitCode: 1,
      }),
    );
    assert.deepEqual(blockers.map((b) => b.code), ["pending_migrations", "prisma_status_not_up_to_date"]);
    assert.match(blockers[0].detail, /^2 pending: 20260102000000_b, 20260103000000_c$/);
  });

  it("failed, divergent, missing objects and catalog differences each block", () => {
    assert.deepEqual(codes(evidence({ history: compareMigrationHistory(LOCAL, [...ALL_APPLIED, row("0_init", { finished: false })]) })), [
      "failed_migrations",
    ]);
    assert.deepEqual(codes(evidence({ history: compareMigrationHistory(LOCAL, [...ALL_APPLIED, row("20991231000000_x")]) })), [
      "divergent_history",
    ]);
    assert.deepEqual(codes(evidence({ compatibility: { ...COMPATIBLE, missingTables: ["market_data_coverage"] } })), [
      "missing_required_objects",
    ]);
    assert.deepEqual(codes(evidence({ compatibility: { ...COMPATIBLE, missingColumns: ["wsb_banbets.outcome_url"] } })), [
      "missing_required_objects",
    ]);
    assert.deepEqual(codes(evidence({ catalogDifferences: [{ kind: "relations", object: "x", problem: "missing" }] })), [
      "schema_mismatch",
    ]);
  });

  it("no history table, or one the role cannot read, blocks", () => {
    assert.deepEqual(codes(evidence({ historyPresent: false, history: compareMigrationHistory(LOCAL, []) })), [
      "history_missing",
    ]);
    assert.deepEqual(codes(evidence({ history: compareMigrationHistory(LOCAL, []) })), ["history_unreadable"]);
  });

  it("a credential that can write blocks even when the schema is compatible", () => {
    assert.deepEqual(codes(evidence({ privileges: { ...READ_ONLY_ROLE, writable_relations: 1 } })), ["not_read_only"]);
  });

  it("Prisma disagreeing, or not finishing, blocks", () => {
    assert.deepEqual(codes(evidence({ prismaExitCode: 1 })), ["prisma_status_not_up_to_date"]);
    assert.deepEqual(codes(evidence({ prismaExitCode: null })), ["prisma_status_not_up_to_date"]);
  });

  it("a checksum difference alone does not block (the catalog comparison covers its effect)", () => {
    const h = compareMigrationHistory(LOCAL, [...ALL_APPLIED.slice(0, 3), row("20260103000000_c", { checksum: sha("crlf") })]);
    assert.deepEqual(h.checksumDifferences, ["20260103000000_c"]);
    assert.deepEqual(codes(evidence({ history: h })), []);
  });
});
