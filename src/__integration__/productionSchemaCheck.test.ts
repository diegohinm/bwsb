import "./requireTestDatabase.js";
// Creates a database and a login role of its own on the server: a throwaway
// PostgreSQL only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import pg from "pg";

import {
  checkerRoleSql,
  compareSchemaCatalog,
  localMigrations,
  readSchemaCatalog,
  type SchemaCatalog,
} from "../lib/productionSchemaCheck.js";

/**
 * The Database Compatibility Check (scripts/check-production-schema.mjs)
 * against a REAL PostgreSQL shaped like production: every migration applied
 * from its file, Prisma's history table created first (so 0_init puts
 * row-level security on it, as it did in production), and the dedicated role
 * created with the exact SQL docs/RELEASE.md gives the operator.
 *
 * Each case changes the database as admin, runs the check as the read-only
 * role, and restores it. The role is also shown unable to write at all.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

type Blocker = { code: string; detail: string };
type Report = {
  verdict: "compatible" | "blocked";
  completed: boolean;
  blockers: Blocker[];
  warnings: string[];
  migrations: { pending: string[]; applied: number | null; divergent: string[] };
  prisma: { exitCode: number | null } | null;
};
type CheckModule = {
  runProductionSchemaCheck(options: Record<string, unknown>): Promise<Report>;
  buildExpectedCatalog(options: Record<string, unknown>): Promise<SchemaCatalog>;
};
const check = (await import(pathToFileURL(path.join(ROOT, "scripts", "check-production-schema.mjs")).href)) as CheckModule;

const suffix = randomBytes(4).toString("hex");
const DB = `schema_gate_${suffix}`;
const ROLE = `gate_checker_${suffix}`;
const PASSWORD = randomBytes(18).toString("base64url");
const LOCAL = localMigrations(ROOT);

const serverUrl = new URL(process.env.DATABASE_URL!);
const urlFor = (user: string, password: string, database = DB, port = serverUrl.port) => {
  const u = new URL(serverUrl.toString());
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  u.port = port;
  u.search = "";
  return u.toString();
};
const ADMIN_URL = urlFor(decodeURIComponent(serverUrl.username), decodeURIComponent(serverUrl.password));
const RO_URL = urlFor(ROLE, PASSWORD);

let server: pg.Client;
let admin: pg.Client;
let expected: SchemaCatalog;

const sql = (q: string, params: unknown[] = []) => admin.query(q, params);
const fileChecksum = (name: string) =>
  createHash("sha256").update(readFileSync(path.join(ROOT, "prisma", "migrations", name, "migration.sql"))).digest("hex");

/** Run the real check as the read-only role; Prisma stubbed unless `prisma: true`. */
function runCheck(over: { url?: string; prisma?: boolean; prismaExit?: number } = {}): Promise<Report> {
  return check.runProductionSchemaCheck({
    env: { ...process.env, PRODUCTION_DATABASE_READONLY_URL: over.url ?? RO_URL, GITHUB_ACTIONS: "", GITHUB_SHA: "integration" },
    root: ROOT,
    expectedCatalog: async () => expected,
    ...(over.prisma ? {} : { prismaStatus: async () => ({ exitCode: over.prismaExit ?? 0 }) }),
    timeoutMs: 120_000,
    log: () => {},
  });
}
const codes = (r: Report) => r.blockers.map((b) => b.code);

/** Change the database, run `fn`, restore — even when an assertion fails. */
async function withChange(apply: string, restore: string, fn: () => Promise<void>) {
  await sql(apply);
  try {
    await fn();
  } finally {
    await sql(restore);
  }
}

/** The catalog and the whole history table, in a canonical order (row order is not data). */
async function state(): Promise<Record<string, string[]>> {
  await admin.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const catalog = await readSchemaCatalog({ query: async (q, p) => (await admin.query(q, p)).rows });
    const history = (await admin.query("SELECT * FROM _prisma_migrations")).rows;
    const canonical = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
    return { ...Object.fromEntries(Object.entries(catalog).map(([k, rows]) => [k, canonical(rows)])), history: canonical(history) };
  } finally {
    await admin.query("ROLLBACK");
  }
}

before(async () => {
  server = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await server.connect();
  await server.query(`CREATE DATABASE ${DB}`);
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  // Prisma creates its table before the first migration runs.
  await sql(`CREATE TABLE "_prisma_migrations" (
    "id" VARCHAR(36) PRIMARY KEY NOT NULL, "checksum" VARCHAR(64) NOT NULL, "finished_at" TIMESTAMPTZ,
    "migration_name" VARCHAR(255) NOT NULL, "logs" TEXT, "rolled_back_at" TIMESTAMPTZ,
    "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(), "applied_steps_count" INTEGER NOT NULL DEFAULT 0)`);
  for (const m of LOCAL) {
    await sql("BEGIN");
    await sql(readFileSync(path.join(ROOT, "prisma", "migrations", m.name, "migration.sql"), "utf8"));
    await sql(
      `INSERT INTO _prisma_migrations (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
       VALUES ($1, $2, $3, now(), now(), 1)`,
      [randomBytes(16).toString("hex"), fileChecksum(m.name), m.name],
    );
    await sql("COMMIT");
  }
  await admin.query("BEGIN");
  expected = await readSchemaCatalog({ query: async (q, p) => (await admin.query(q, p)).rows });
  await admin.query("ROLLBACK");
  // The documented role, verbatim.
  await sql(checkerRoleSql(ROLE, PASSWORD, DB));
});

after(async () => {
  await admin?.end().catch(() => {});
  await server?.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`).catch(() => {});
  await server?.query(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
  await server?.end().catch(() => {});
});

describe("Database Compatibility Check against a real PostgreSQL, as the documented read-only role", () => {
  it("production shaped like this commit's migrations is compatible, and Prisma agrees", async () => {
    const report = await runCheck({ prisma: true });
    assert.equal(report.verdict, "compatible", JSON.stringify(report.blockers));
    assert.equal(report.prisma?.exitCode, 0);
    assert.equal(report.migrations.applied, LOCAL.length);
    assert.deepEqual(report.warnings, [], "the documented role triggers no privilege warning on a plain server");
  });

  it("the checker leaves the database exactly as it found it", async () => {
    const before = await state();
    await runCheck({ prisma: true });
    assert.deepEqual(await state(), before);
  });

  it("the documented role cannot write, create or read application data", async () => {
    const ro = new pg.Client({ connectionString: RO_URL });
    await ro.connect();
    try {
      for (const statement of [
        "CREATE TABLE gate_probe (id int)",
        "INSERT INTO _prisma_migrations (id, checksum, migration_name) VALUES ('x', 'x', 'x')",
        "UPDATE _prisma_migrations SET logs = 'x'",
        "DELETE FROM _prisma_migrations",
      ]) {
        await assert.rejects(ro.query(statement), (err: { code?: string }) => ["25006", "42501"].includes(err.code ?? ""), statement);
      }
      await assert.rejects(ro.query("SELECT count(*) FROM wsb_banbets"), (err: { code?: string }) => err.code === "42501");
      const { rows } = await ro.query("SELECT count(*)::int AS n FROM _prisma_migrations");
      assert.equal(rows[0].n, LOCAL.length, "the policy makes the history readable");
    } finally {
      await ro.end();
    }
  });

  it("pending migrations (the last four, as in production on 2027-01-01) block; Prisma agrees", async () => {
    const lastFour = LOCAL.slice(-4).map((m) => m.name);
    const saved = (await sql("SELECT * FROM _prisma_migrations WHERE migration_name = ANY($1)", [lastFour])).rows;
    await sql("DELETE FROM _prisma_migrations WHERE migration_name = ANY($1)", [lastFour]);
    try {
      const report = await runCheck({ prisma: true });
      assert.equal(report.verdict, "blocked");
      assert.deepEqual(report.migrations.pending, lastFour);
      assert.ok(codes(report).includes("pending_migrations"));
      assert.equal(report.prisma?.exitCode, 1);
    } finally {
      for (const r of saved) {
        await sql(
          `INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, logs, rolled_back_at, started_at, applied_steps_count)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [r.id, r.checksum, r.finished_at, r.migration_name, r.logs, r.rolled_back_at, r.started_at, r.applied_steps_count],
        );
      }
    }
  });

  it("a failed migration blocks", async () => {
    const last = LOCAL.at(-1)!.name;
    await withChange(
      `UPDATE _prisma_migrations SET finished_at = NULL WHERE migration_name = '${last}'`,
      `UPDATE _prisma_migrations SET finished_at = now() WHERE migration_name = '${last}'`,
      async () => {
        const report = await runCheck();
        assert.ok(codes(report).includes("failed_migrations"), JSON.stringify(report.blockers));
      },
    );
  });

  it("a divergent history blocks although `prisma migrate status` calls it up to date", async () => {
    await withChange(
      `INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, applied_steps_count)
       VALUES ('divergent-${suffix}', repeat('0', 64), '20991231000000_only_in_production', now(), 1)`,
      `DELETE FROM _prisma_migrations WHERE id = 'divergent-${suffix}'`,
      async () => {
        const report = await runCheck({ prisma: true });
        assert.equal(report.prisma?.exitCode, 0, "Prisma 6.19.3 does not see it");
        assert.deepEqual(codes(report), ["divergent_history"]);
        assert.deepEqual(report.migrations.divergent, ["20991231000000_only_in_production"]);
      },
    );
  });

  it("a missing table blocks", async () => {
    await withChange("ALTER TABLE cache_versions RENAME TO cache_versions_hidden", "ALTER TABLE cache_versions_hidden RENAME TO cache_versions", async () => {
      const report = await runCheck();
      assert.deepEqual(codes(report), ["missing_required_objects", "schema_mismatch"]);
      assert.match(report.blockers[0].detail, /table cache_versions/);
    });
  });

  it("a missing column blocks", async () => {
    await withChange(
      "ALTER TABLE wsb_banbets RENAME COLUMN outcome_url TO outcome_url_hidden",
      "ALTER TABLE wsb_banbets RENAME COLUMN outcome_url_hidden TO outcome_url",
      async () => {
        const report = await runCheck();
        assert.deepEqual(codes(report), ["missing_required_objects", "schema_mismatch"]);
        assert.match(report.blockers[0].detail, /column wsb_banbets\.outcome_url/);
      },
    );
  });

  it("a missing constraint or index the curated list does not name still blocks (catalog comparison)", async () => {
    await withChange(
      "ALTER TABLE market_data_coverage DROP CONSTRAINT market_data_coverage_records_check",
      'ALTER TABLE market_data_coverage ADD CONSTRAINT market_data_coverage_records_check CHECK ("records" >= 0)',
      async () => {
        const report = await runCheck();
        assert.deepEqual(codes(report), ["schema_mismatch"]);
        assert.match(report.blockers[0].detail, /missing constraint market_data_coverage\.market_data_coverage_records_check/);
      },
    );
  });

  it("without the SELECT policy the history is invisible (row-level security) and the check blocks", async () => {
    await withChange(
      `DROP POLICY ${ROLE}_read_migration_history ON _prisma_migrations`,
      `CREATE POLICY ${ROLE}_read_migration_history ON _prisma_migrations FOR SELECT TO ${ROLE} USING (true)`,
      async () => {
        const report = await runCheck();
        assert.ok(codes(report).includes("history_unreadable"), JSON.stringify(report.blockers));
      },
    );
  });

  it("a permission error blocks", async () => {
    await withChange(`REVOKE SELECT ON _prisma_migrations FROM ${ROLE}`, `GRANT SELECT ON _prisma_migrations TO ${ROLE}`, async () => {
      const report = await runCheck();
      assert.deepEqual(codes(report), ["permission_denied"]);
    });
  });

  it("a lock held on the history table times out (lock_timeout) and blocks", async () => {
    const holder = new pg.Client({ connectionString: ADMIN_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE _prisma_migrations IN ACCESS EXCLUSIVE MODE");
      const report = await runCheck();
      assert.deepEqual(codes(report), ["timeout"]);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await holder.end();
    }
  });

  it("an unreachable server, invalid credentials and the owner credential each block", async () => {
    assert.deepEqual(codes(await runCheck({ url: urlFor(ROLE, PASSWORD, DB, "1") })), ["connection_failed"]);
    // A role that does not exist: rejected under scram (28P01) and under the
    // `trust` a server may grant to 127.0.0.1 (28000) alike, unlike a wrong
    // password, which `trust` accepts.
    const unknownRole = `gate_unknown_${suffix}`;
    const wrong = await runCheck({ url: urlFor(unknownRole, "wrong-password-0000000") });
    assert.deepEqual(codes(wrong), ["authentication_failed"]);
    assert.doesNotMatch(JSON.stringify(wrong), new RegExp(unknownRole));
    const owner = await runCheck({ url: ADMIN_URL });
    assert.deepEqual(codes(owner), ["not_read_only"]);
  });

  it("the expected schema the CI job builds (throwaway container, production's major) matches these migrations", async () => {
    const built = await check.buildExpectedCatalog({ root: ROOT, env: process.env });
    assert.deepEqual(compareSchemaCatalog(built, expected), [], "nothing the container has is missing here");
    const prismaTable = (o: string) => o === "_prisma_migrations" || o.startsWith("_prisma_migrations.") || o.startsWith("_prisma_migrations_");
    const reverse = compareSchemaCatalog(expected, built).filter((d) => !prismaTable(d.object));
    assert.deepEqual(reverse, [], "and nothing here is missing there, Prisma's own table aside");
  });
});
