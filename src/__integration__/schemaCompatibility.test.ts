import "./requireTestDatabase.js";
// Creates and drops a second database on the throwaway server.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";

import express from "express";
import pg from "pg";

import { checkSchemaCompatibility, shippedMigrations, type SchemaQuery } from "../lib/schemaCompatibility.js";
import { resetSchemaGateForTests, schemaGateState, startSchemaGate } from "../lib/schemaGate.js";
import { createSchemaGateMiddleware } from "../middleware/schemaGate.js";
import { createHealthProbeRouter } from "../routes/health.routes.js";

/**
 * THE 2026-12-30 INCIDENT, REPRODUCED: the new build against the previous
 * production schema.
 *
 * A second database on the throwaway server is migrated by the real Prisma CLI
 * (`prisma migrate deploy`, so `_prisma_migrations` exists exactly as in
 * production) up to 20261216100000_community — production's state that day.
 * Then:
 *   - the queries the incident failed on fail here too (proof the fixture is
 *     the incident, not a lookalike);
 *   - the schema check calls it incompatible and names the four migrations;
 *   - the API's probe answers 503 and application routes are refused;
 *   - applying the remaining migrations with the same CLI makes the SAME
 *     running gate verify it, and the probe answers 200 — no restart.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PRISMA_CLI = createRequire(import.meta.url).resolve("prisma/build/index.js");
const SHIPPED = shippedMigrations(ROOT)!;
const PREVIOUS = SHIPPED.filter((m) => m <= "20261216100000_community");
const OLD_DB = "schema_compat_previous_production";

const serverUrl = process.env.DATABASE_URL!;
const oldUrl = (() => {
  const u = new URL(serverUrl);
  u.pathname = `/${OLD_DB}`;
  return u.toString();
})();

let work: string;
let admin: pg.Client;
let old: pg.Client;

/** `prisma migrate deploy` from a folder holding only `migrations`. */
function migrateDeploy(migrations: string[]): string {
  rmSync(path.join(work, "migrations"), { recursive: true, force: true });
  for (const m of migrations) {
    cpSync(path.join(ROOT, "prisma", "migrations", m), path.join(work, "migrations", m), { recursive: true });
  }
  const result = spawnSync(process.execPath, [PRISMA_CLI, "migrate", "deploy", "--schema", path.join(work, "schema.prisma")], {
    cwd: work,
    env: { ...process.env, DATABASE_URL: oldUrl, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
    encoding: "utf8",
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, `prisma migrate deploy failed:\n${output}`);
  return output;
}

const pgQuery = (client: pg.Client): SchemaQuery => ({
  query: async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[],
});

async function listen(app: express.Express): Promise<{ server: Server; baseUrl: string }> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

before(async () => {
  admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${OLD_DB}`);
  await admin.query(`CREATE DATABASE ${OLD_DB}`);
  work = mkdtempSync(path.join(tmpdir(), "bwsb-schema-compat-"));
  writeFileSync(path.join(work, "schema.prisma"), readFileSync(path.join(ROOT, "prisma", "schema.prisma"), "utf8"));
  migrateDeploy(PREVIOUS);
  old = new pg.Client({ connectionString: oldUrl });
  await old.connect();
});

after(async () => {
  resetSchemaGateForTests();
  await old?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${OLD_DB} WITH (FORCE)`);
  await admin?.end();
  // Best effort: on Windows a just-exited CLI can hold the folder for a moment.
  if (work) {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      console.warn(`[schema-compat] temporary folder left behind: ${err instanceof Error ? err.message : err}`);
    }
  }
});

describe("the new build against the previous production schema", () => {
  test("the fixture is production's 2026-12-30 schema: 33 migrations, newest 20261216100000_community", async () => {
    const { rows } = await old.query<{ n: number; newest: string }>(
      `SELECT count(*)::int AS n, max(migration_name) AS newest FROM _prisma_migrations WHERE finished_at IS NOT NULL`,
    );
    assert.equal(rows[0].n, PREVIOUS.length);
    assert.equal(rows[0].newest, "20261216100000_community");
  });

  // The statements the new code issues (Prisma names every model column), as
  // plain SQL on this connection: one PrismaClient per process is a rule here.
  const INCIDENT_QUERIES = [
    ["SELECT id, outcome_url FROM wsb_banbets LIMIT 1", /outcome_url/],
    ["SELECT id FROM market_data_coverage LIMIT 1", /market_data_coverage/],
    ["SELECT circuit_state, consecutive_successes FROM reddit_ingestion_cursors LIMIT 1", /circuit_state/],
    ["SELECT namespace FROM cache_versions LIMIT 1", /cache_versions/],
  ] as const;

  test("without the gate, the new code fails exactly as production did", async () => {
    for (const [sql, error] of INCIDENT_QUERIES) {
      await assert.rejects(() => old.query(sql), error, sql);
    }
  });

  test("the schema check calls it incompatible and names the four migrations", async () => {
    const result = await checkSchemaCompatibility(pgQuery(old), { required: SHIPPED, requireHistory: true });
    assert.equal(result.compatible, false);
    assert.equal(result.migrationHistory, "present");
    assert.equal(result.schemaVersion, "20261216100000_community");
    assert.deepEqual(result.missingMigrations, [
      "20261217120000_enable_rls_remaining_tables",
      "20261230120000_data_infrastructure",
      "20261230160000_market_data_coverage",
      "20261230180000_banbet_outcome_permalink",
    ]);
    assert.ok(result.missingTables.includes("market_data_coverage"));
    assert.ok(result.missingColumns.includes("wsb_banbets.outcome_url"));
  });

  test("the API is not ready while incompatible, and becomes ready after `prisma migrate deploy` without a restart", async () => {
    const quiet = { log: () => undefined, error: () => undefined };
    const first = await startSchemaGate({
      db: pgQuery(old),
      requireHistory: true,
      required: SHIPPED,
      label: "integration",
      retryMs: 100,
      log: quiet,
    });
    assert.equal(first.status, "incompatible");

    let handled = 0;
    const app = express();
    app.use(createHealthProbeRouter({ checkDatabase: async () => undefined }));
    app.use(["/api", "/auth"], createSchemaGateMiddleware());
    app.get("/api/wsb/banbets/activity", (_req, res) => {
      handled += 1;
      res.json({ data: [] });
    });
    const { server, baseUrl } = await listen(app);
    try {
      assert.equal((await fetch(`${baseUrl}/health`)).status, 503);
      assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 503);
      assert.equal((await fetch(`${baseUrl}/health/live`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/wsb/banbets/activity`)).status, 503);
      assert.equal(handled, 0, "no request reached a query that cannot succeed");

      // The operator step: the same CLI, the full folder. Exactly four are applied.
      const output = migrateDeploy(SHIPPED);
      for (const m of first.result!.missingMigrations) assert.match(output, new RegExp(m));
      for (const m of PREVIOUS) assert.doesNotMatch(output, new RegExp(`└─ ${m}`), `${m} was already applied`);

      const deadline = Date.now() + 10_000;
      while (schemaGateState().status !== "compatible" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(schemaGateState().status, "compatible");
      assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/wsb/banbets/activity`)).status, 200);
      assert.equal(handled, 1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // And the queries the incident failed on now succeed.
    for (const [sql] of INCIDENT_QUERIES) {
      const { rows } = await old.query(sql);
      assert.deepEqual(rows, [], sql);
    }
  });
});
