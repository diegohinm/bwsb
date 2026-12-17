/**
 * Every table and view in `public` stays off Supabase's browser-facing Data API
 * (prisma/README.md, "Row Level Security"): 0_init enables RLS on the tables
 * that existed then, so a table created by any LATER migration needs its own
 * `ENABLE ROW LEVEL SECURITY` (in that migration or a later one), and a view —
 * which runs with its owner's rights and so is not covered by the RLS of the
 * tables it reads — needs its privileges revoked. These tests read the
 * migration files as text (no database) and fail when a new migration forgets.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const MIGRATIONS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'prisma',
  'migrations',
)

/** [{ name, sql }] in the order Prisma applies them, SQL comments stripped. */
const migrations = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
  .map((name) => ({
    name,
    sql: readFileSync(path.join(MIGRATIONS, name, 'migration.sql'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/--[^\n]*/g, ''),
  }))

const ident = String.raw`"?([A-Za-z_][A-Za-z0-9_]*)"?`

function created(sql, kind) {
  const pattern =
    kind === 'table'
      ? new RegExp(String.raw`CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?${ident}`, 'gi')
      : new RegExp(String.raw`CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+(?:"?public"?\.)?${ident}`, 'gi')
  return [...sql.matchAll(pattern)].map((m) => m[1].toLowerCase())
}

const rlsEnabled = (sql, table) =>
  new RegExp(
    String.raw`ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?${table}"?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY`,
    'i',
  ).test(sql)

/** `REVOKE ALL ON a, b, c FROM PUBLIC` naming the view. */
const revokedFromPublic = (sql, view) =>
  [...sql.matchAll(/REVOKE\s+ALL\s+ON\s+([^;]*?)\s+FROM\s+PUBLIC/gi)].some((m) =>
    m[1]
      .split(',')
      .map((name) => name.trim().replace(/"/g, '').replace(/^public\./i, '').toLowerCase())
      .includes(view),
  )

const later = migrations.filter((m) => m.name !== '0_init')

describe('prisma migrations keep public objects off the Supabase Data API', () => {
  it('0_init enables RLS on every table that existed when it ran', () => {
    const init = migrations.find((m) => m.name === '0_init')
    assert.ok(init, '0_init migration not found')
    assert.match(init.sql, /FOR\s+t\s+IN\s+SELECT\s+tablename\s+FROM\s+pg_tables\s+WHERE\s+schemaname\s*=\s*'public'/i)
    assert.match(init.sql, /ENABLE\s+ROW\s+LEVEL\s+SECURITY/i)
  })

  it('found the tables and views created after 0_init (the scan is not vacuous)', () => {
    const tables = later.flatMap((m) => created(m.sql, 'table'))
    const views = later.flatMap((m) => created(m.sql, 'view'))
    assert.ok(tables.includes('yolo_bets'), 'expected yolo_bets among the scanned tables')
    assert.ok(tables.includes('championship_entries'), 'expected championship_entries among the scanned tables')
    assert.ok(views.includes('championship_bets'), 'expected championship_bets among the scanned views')
  })

  for (const [index, migration] of later.entries()) {
    const fromHere = later.slice(index)
    for (const table of created(migration.sql, 'table')) {
      it(`table ${table} (${migration.name}) has RLS enabled`, () => {
        assert.ok(
          fromHere.some((m) => rlsEnabled(m.sql, table)),
          `${migration.name} creates "${table}" but no migration from it on runs ` +
            `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`,
        )
      })
    }
    for (const view of created(migration.sql, 'view')) {
      it(`view ${view} (${migration.name}) is revoked from PUBLIC`, () => {
        assert.ok(
          fromHere.some((m) => revokedFromPublic(m.sql, view)),
          `${migration.name} creates view "${view}" but no migration from it on runs ` +
            `REVOKE ALL ON ${view} FROM PUBLIC (and from anon/authenticated)`,
        )
      })
    }
  }
})
