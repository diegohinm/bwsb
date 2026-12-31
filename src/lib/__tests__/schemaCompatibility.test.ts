import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";

import {
  checkSchemaCompatibility,
  describeIncompatibility,
  REQUIRED_SCHEMA_OBJECTS,
  REQUIRED_SCHEMA_VERSION,
  requiredMigrations,
  shippedMigrations,
  type SchemaQuery,
} from "../schemaCompatibility.js";
import {
  assertSchemaNotIncompatible,
  onSchemaCompatible,
  resetSchemaGateForTests,
  schemaGatePermits,
  schemaGateState,
  SchemaIncompatibleError,
  setSchemaGateStateForTests,
  startSchemaGate,
} from "../schemaGate.js";
import { assertProviderCallsAllowed } from "../../config/serviceRole.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SHIPPED = shippedMigrations(ROOT) ?? [];

/**
 * The production database as it was on 2026-12-30: every migration up to
 * 20261216100000_community, none of the four that followed, none of their
 * objects. The new build must call it incompatible and name what is missing.
 */
const PREVIOUS_PRODUCTION = SHIPPED.filter((m) => m <= "20261216100000_community");
const ALL_TABLES = new Set<string>(REQUIRED_SCHEMA_OBJECTS.tables);
const ALL_COLUMNS = new Set(REQUIRED_SCHEMA_OBJECTS.columns.map(([t, c]) => `${t}.${c}`));
const ALL_INDEXES = new Set<string>(REQUIRED_SCHEMA_OBJECTS.indexes);

type FakeCatalog = {
  history?: Array<{ migration_name: string; finished: boolean; rolled_back: boolean }> | null;
  tables?: Set<string>;
  columns?: Set<string>;
  indexes?: Set<string>;
};

/** A catalog answered from memory, matched on the queries checkSchemaCompatibility issues. */
function fakeDb(catalog: FakeCatalog, calls: string[] = []): SchemaQuery {
  const tables = catalog.tables ?? ALL_TABLES;
  const columns = catalog.columns ?? ALL_COLUMNS;
  const indexes = catalog.indexes ?? ALL_INDEXES;
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      calls.push(sql);
      if (/\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bALTER\b|\bCREATE\b|\bDROP\b/i.test(sql)) {
        throw new Error(`the schema check must be read-only, got: ${sql}`);
      }
      if (sql.includes("to_regclass('public._prisma_migrations')")) {
        return [{ present: catalog.history !== null }] as T[];
      }
      if (sql.includes("FROM _prisma_migrations")) return (catalog.history ?? []) as T[];
      if (sql.includes("unnest($1::text[]) AS t")) {
        return (params[0] as string[]).map((name) => ({ name, present: tables.has(name) })) as T[];
      }
      if (sql.includes("information_schema.columns")) {
        const [ts, cs] = params as [string[], string[]];
        return ts
          .map((t, i) => ({ table_name: t, column_name: cs[i] }))
          .filter((r) => columns.has(`${r.table_name}.${r.column_name}`)) as T[];
      }
      if (sql.includes("pg_indexes")) {
        return (params[0] as string[]).filter((i) => indexes.has(i)).map((indexname) => ({ indexname })) as T[];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

const applied = (names: string[]) => names.map((migration_name) => ({ migration_name, finished: true, rolled_back: false }));

describe("the build's schema requirement", () => {
  it("REQUIRED_SCHEMA_VERSION is the newest migration folder", () => {
    assert.ok(SHIPPED.length > 30, "the migrations folder is readable from the repository");
    assert.equal(REQUIRED_SCHEMA_VERSION, SHIPPED.at(-1));
  });

  it("every required table, column and index is created by a shipped migration", () => {
    const sql = SHIPPED.map((m) => readFileSync(path.join(ROOT, "prisma", "migrations", m, "migration.sql"), "utf8")).join("\n");
    for (const table of REQUIRED_SCHEMA_OBJECTS.tables) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS "${table}"`), table);
    }
    for (const [, column] of REQUIRED_SCHEMA_OBJECTS.columns) {
      assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS "${column}"`), column);
    }
    for (const index of REQUIRED_SCHEMA_OBJECTS.indexes) {
      assert.match(sql, new RegExp(`INDEX IF NOT EXISTS "${index}"`), index);
    }
  });

  it("without the migrations folder (the Docker runtime image) the declared version is still required", () => {
    assert.deepEqual(requiredMigrations(null), [REQUIRED_SCHEMA_VERSION]);
    assert.deepEqual(requiredMigrations(["0_init"]), ["0_init", REQUIRED_SCHEMA_VERSION]);
    assert.equal(shippedMigrations(path.join(ROOT, "does-not-exist")), null);
  });
});

describe("checkSchemaCompatibility", () => {
  it("the new build against the previous production schema is INCOMPATIBLE and names the four migrations and every object", async () => {
    const result = await checkSchemaCompatibility(
      fakeDb({ history: applied(PREVIOUS_PRODUCTION), tables: new Set(), columns: new Set(), indexes: new Set() }),
      { required: SHIPPED, requireHistory: true },
    );
    assert.equal(result.compatible, false);
    assert.equal(result.schemaVersion, "20261216100000_community");
    assert.deepEqual(result.missingMigrations, [
      "20261217120000_enable_rls_remaining_tables",
      "20261230120000_data_infrastructure",
      "20261230160000_market_data_coverage",
      "20261230180000_banbet_outcome_permalink",
    ]);
    assert.deepEqual(result.missingTables, [...REQUIRED_SCHEMA_OBJECTS.tables]);
    assert.deepEqual(result.missingColumns, [
      "wsb_banbets.outcome_url",
      "reddit_ingestion_cursors.circuit_state",
      "reddit_ingestion_cursors.consecutive_successes",
    ]);
    assert.deepEqual(result.missingIndexes, [...REQUIRED_SCHEMA_OBJECTS.indexes]);
    const line = describeIncompatibility(result);
    assert.match(line, /schema is 20261216100000_community, this build requires 20261230180000_banbet_outcome_permalink/);
    assert.match(line, /market_data_coverage/);
    assert.doesNotMatch(line, /postgres(ql)?:\/\//);
  });

  it("a fully migrated database is compatible", async () => {
    const result = await checkSchemaCompatibility(fakeDb({ history: applied(SHIPPED) }), { required: SHIPPED, requireHistory: true });
    assert.equal(result.compatible, true);
    assert.equal(result.schemaVersion, REQUIRED_SCHEMA_VERSION);
    assert.deepEqual(result.missingMigrations, []);
  });

  it("a database AHEAD of the build (code rolled back after a migration) is compatible", async () => {
    const result = await checkSchemaCompatibility(
      fakeDb({ history: applied([...SHIPPED, "20270101000000_future"]) }),
      { required: SHIPPED, requireHistory: true },
    );
    assert.equal(result.compatible, true);
    assert.equal(result.schemaVersion, "20270101000000_future");
  });

  it("a migration in Prisma's failed state is incompatible even when it is not required", async () => {
    const history = [...applied(SHIPPED), { migration_name: "20270101000000_future", finished: false, rolled_back: false }];
    const result = await checkSchemaCompatibility(fakeDb({ history }), { required: SHIPPED, requireHistory: true });
    assert.equal(result.compatible, false);
    assert.deepEqual(result.failedMigrations, ["20270101000000_future"]);
  });

  it("a rolled-back attempt followed by a successful one counts as applied", async () => {
    const last = SHIPPED.at(-1)!;
    const history = [
      ...applied(SHIPPED.slice(0, -1)),
      { migration_name: last, finished: false, rolled_back: true },
      { migration_name: last, finished: true, rolled_back: false },
    ];
    const result = await checkSchemaCompatibility(fakeDb({ history }), { required: SHIPPED, requireHistory: true });
    assert.equal(result.compatible, true);
  });

  it("a history that says applied while an object is missing is incompatible", async () => {
    const columns = new Set(ALL_COLUMNS);
    columns.delete("wsb_banbets.outcome_url");
    const result = await checkSchemaCompatibility(fakeDb({ history: applied(SHIPPED), columns }), {
      required: SHIPPED,
      requireHistory: true,
    });
    assert.equal(result.compatible, false);
    assert.deepEqual(result.missingMigrations, []);
    assert.deepEqual(result.missingColumns, ["wsb_banbets.outcome_url"]);
  });

  it("no history table: incompatible when history is required (production), objects-only otherwise", async () => {
    const strict = await checkSchemaCompatibility(fakeDb({ history: null }), { required: SHIPPED, requireHistory: true });
    assert.equal(strict.compatible, false);
    assert.equal(strict.migrationHistory, "absent");
    assert.equal(strict.missingMigrations.length, SHIPPED.length);

    const lenient = await checkSchemaCompatibility(fakeDb({ history: null }), { required: SHIPPED, requireHistory: false });
    assert.equal(lenient.compatible, true);
    const missingTable = await checkSchemaCompatibility(fakeDb({ history: null, tables: new Set() }), {
      required: SHIPPED,
      requireHistory: false,
    });
    assert.equal(missingTable.compatible, false);
  });

  it("issues only read queries", async () => {
    const calls: string[] = [];
    await checkSchemaCompatibility(fakeDb({ history: applied(SHIPPED) }, calls), { required: SHIPPED, requireHistory: true });
    assert.equal(calls.length, 5);
    for (const sql of calls) assert.match(sql.trim(), /^SELECT/);
  });
});

describe("the schema gate", () => {
  afterEach(() => resetSchemaGateForTests());
  const quiet = { log: () => undefined, error: () => undefined };

  it("is off until started and then blocks nothing", () => {
    assert.equal(schemaGateState().status, "off");
    assert.equal(schemaGatePermits(), true);
    assert.doesNotThrow(() => assertSchemaNotIncompatible());
  });

  it("verifies a compatible schema once and runs the waiting callbacks", async () => {
    let started = 0;
    onSchemaCompatible(() => (started += 1));
    const state = await startSchemaGate({
      db: fakeDb({ history: applied(SHIPPED) }),
      requireHistory: true,
      required: SHIPPED,
      label: "test",
      log: quiet,
    });
    assert.equal(state.status, "compatible");
    assert.equal(started, 1);
    onSchemaCompatible(() => (started += 1));
    assert.equal(started, 2, "a callback registered after verification runs immediately");
  });

  it("an incompatible schema blocks provider calls, and a later check after the migrations unblocks them", async () => {
    let history = applied(PREVIOUS_PRODUCTION);
    let objects = { tables: new Set<string>(), columns: new Set<string>(), indexes: new Set<string>() };
    const db: SchemaQuery = { query: (sql, params) => fakeDb({ history, ...objects }).query(sql, params) };
    let started = 0;
    onSchemaCompatible(() => (started += 1));

    const first = await startSchemaGate({ db, requireHistory: true, required: SHIPPED, label: "test", retryMs: 20, log: quiet });
    assert.equal(first.status, "incompatible");
    assert.equal(schemaGatePermits(), false);
    assert.throws(() => assertProviderCallsAllowed("Databento"), SchemaIncompatibleError);
    assert.equal(started, 0);

    // The operator applies the migrations; the gate's retry picks it up.
    history = applied(SHIPPED);
    objects = { tables: ALL_TABLES, columns: ALL_COLUMNS, indexes: ALL_INDEXES };
    const deadline = Date.now() + 5_000;
    while (schemaGateState().status !== "compatible" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(schemaGateState().status, "compatible");
    assert.equal(started, 1);
    assert.doesNotThrow(() => assertSchemaNotIncompatible());
  });

  it("a database that cannot be queried is unreachable (not incompatible) and is retried", async () => {
    let fail = true;
    const db: SchemaQuery = {
      query: async (sql, params) => {
        if (fail) throw new Error("connect ECONNREFUSED\nstack line");
        return fakeDb({ history: applied(SHIPPED) }).query(sql, params);
      },
    };
    const first = await startSchemaGate({ db, requireHistory: true, required: SHIPPED, label: "test", retryMs: 20, log: quiet });
    assert.equal(first.status, "unreachable");
    assert.equal(first.error, "connect ECONNREFUSED");
    assert.equal(schemaGatePermits(), false, "not verified is not ready");
    assert.doesNotThrow(() => assertSchemaNotIncompatible(), "only a definitive verdict refuses provider calls");
    fail = false;
    const deadline = Date.now() + 5_000;
    while (schemaGateState().status !== "compatible" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    assert.equal(schemaGateState().status, "compatible");
  });

  it("forcing a state for tests works through the same transitions", () => {
    setSchemaGateStateForTests({ status: "incompatible", since: new Date().toISOString() });
    assert.throws(() => assertSchemaNotIncompatible(), /incompatible/);
  });
});
