import "./requireTestDatabase.js";
// Creates cluster roles (rolled back) and inspects every table: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";

import { Prisma } from "@prisma/client";

import { disconnectPrisma, prisma } from "../lib/prisma.js";

/**
 * ROW LEVEL SECURITY, as the migrations leave it (prisma/README.md, "Row Level
 * Security"). Every table in `public` has RLS on and no policies, so Supabase's
 * browser-facing roles (anon, authenticated) read and write nothing even if a
 * grant ever reaches them; bwsb connects as the tables' owner and bypasses RLS.
 *
 * 20261217120000 fixed sixteen tables later migrations had created without it
 * (yolo_bets, championship_entries, user_calendar_preferences,
 * virtual_equity_snapshots, worker state…). These tests fail if a future
 * migration creates a table without it again, or forces RLS on the owner.
 */

after(async () => {
  await disconnectPrisma();
});

const ROLLBACK = new Error("rollback rls probe");

describe("row level security", () => {
  test("every table in public has RLS enabled and none forces it on the owner", async () => {
    const off = await prisma.$queryRaw<{ relname: string }[]>`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relrowsecurity
       ORDER BY 1`;
    assert.deepEqual(off.map((r) => r.relname), [], "tables without RLS");
    const forced = await prisma.$queryRaw<{ relname: string }[]>`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relforcerowsecurity
       ORDER BY 1`;
    assert.deepEqual(forced.map((r) => r.relname), [], "FORCE RLS would lock bwsb (the owner) out");
  });

  test("views over user rows grant nothing to PUBLIC (a view runs with its owner's rights)", async () => {
    const open = await prisma.$queryRaw<{ relname: string }[]>`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN ('championship_bets','championship_ranks')
         AND EXISTS (SELECT 1 FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
                      WHERE a.grantee = 0)`;
    assert.deepEqual(open.map((r) => r.relname), []);
  });

  test("with worst-case grants, anon and authenticated see and change nothing; the owner is unaffected", async () => {
    const probed = ["yolo_bets", "championship_entries", "ticker_aliases", "user_calendar_preferences", "virtual_equity_snapshots"];
    const [{ owner }] = await prisma.$queryRaw<{ owner: number }[]>`SELECT count(*)::int AS owner FROM ticker_aliases`;
    assert.ok(owner > 0, "the alias seed gives the owner rows to compare against");

    await assert.rejects(
      prisma.$transaction(
        async (tx) => {
          // Supabase-like roles, created inside this transaction and rolled back.
          await tx.$executeRawUnsafe(`DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
          END $$`);
          // The worst a Supabase project can grant: USAGE + every privilege.
          await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO anon, authenticated`);
          await tx.$executeRawUnsafe(`GRANT ALL ON ${probed.join(", ")} TO anon, authenticated`);

          for (const role of ["anon", "authenticated"]) {
            await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
            for (const table of probed) {
              const [{ n }] = await tx.$queryRaw<{ n: number }[]>(
                Prisma.sql`SELECT count(*)::int AS n FROM ${Prisma.raw(table)}`,
              );
              assert.equal(n, 0, `${role} reads ${table}`);
            }
            const updated = await tx.$executeRawUnsafe(`UPDATE ticker_aliases SET requires_context = NOT requires_context`);
            assert.equal(updated, 0, `${role} updates ticker_aliases`);
            const deleted = await tx.$executeRawUnsafe(`DELETE FROM ticker_aliases`);
            assert.equal(deleted, 0, `${role} deletes ticker_aliases`);
            await tx.$executeRawUnsafe(`SAVEPOINT ins`);
            await assert.rejects(
              tx.$executeRawUnsafe(`INSERT INTO ticker_aliases(alias, ticker) VALUES ('rls-probe-${role}', 'AAPL')`),
              /row-level security/,
              `${role} inserts into ticker_aliases`,
            );
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ins`);
            await tx.$executeRawUnsafe(`RESET ROLE`);
          }

          const [{ after: still }] = await tx.$queryRaw<{ after: number }[]>`SELECT count(*)::int AS after FROM ticker_aliases`;
          assert.equal(still, owner, "the owner still sees every row");
          throw ROLLBACK;
        },
        { timeout: 30_000 },
      ),
      (err) => err === ROLLBACK,
    );
  });
});
