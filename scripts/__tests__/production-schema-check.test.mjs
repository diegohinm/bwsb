/**
 * The Database Compatibility Check and the deploy step, end to end, against a
 * fake database and fake hooks: no network, no Docker, no real credential.
 * Every outcome that is not a verified "compatible" must block, and no hook
 * may be called unless the recheck passed. (The same check against a real
 * PostgreSQL, with the documented read-only role: src/__integration__/
 * productionSchemaCheck.test.ts.)
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { CATALOG_QUERIES, HISTORY_SQL, PRIVILEGE_AUDIT_SQL, localMigrations } from '../../src/lib/productionSchemaCheck.ts'
import { REQUIRED_SCHEMA_OBJECTS } from '../../src/lib/schemaCompatibility.ts'
import { classifyError, connectionTarget, main, runProductionSchemaCheck, scrub } from '../check-production-schema.mjs'
import { deployProduction, hookUrl } from '../deploy-production.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const LOCAL = localMigrations(ROOT)
const SHA = 'a'.repeat(40)
const PASSWORD = 'S3cretPassw0rd-XYZ'
const URL_ = `postgresql://schema_checker.abcdefghijklmnop:${PASSWORD}@aws-0-us-east-1.pooler.supabase.com:5432/postgres`

const READ_ONLY_ROLE = {
  role: 'schema_checker',
  superuser: false,
  create_role: false,
  create_db: false,
  replication: false,
  bypass_rls: false,
  create_schema: false,
  create_in_public: false,
  writable_relations: 0,
  readable_relations: 1,
  transaction_read_only: 'on',
}

const CATALOG = {
  relations: [{ name: 'wsb_banbets', kind: 'r' }, { name: 'market_data_coverage', kind: 'r' }],
  columns: [
    { tbl: 'wsb_banbets', col: 'id', type: 'bigint', not_null: true, has_default: true },
    { tbl: 'wsb_banbets', col: 'outcome_url', type: 'text', not_null: false, has_default: false },
  ],
  indexes: [{ name: 'market_data_coverage_lookup_idx', tbl: 'market_data_coverage', uniq: false, prim: false, def: 'CREATE INDEX …' }],
  constraints: [{ name: 'market_data_coverage_pkey', tbl: 'market_data_coverage', type: 'p', def: 'PRIMARY KEY (id)' }],
  functions: [],
  triggers: [],
  extensions: [{ name: 'pgcrypto' }],
}
const clone = (v) => JSON.parse(JSON.stringify(v))
const applied = (migrations = LOCAL) =>
  migrations.map((m) => ({ migration_name: m.name, checksum: m.checksums[0], finished: true, rolled_back: false }))

const WRITE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|LOCK|CALL|DO)\b/i

/**
 * A database answered from memory, matched on the statements the check sends.
 * Every statement is recorded; a write or DDL statement fails the test.
 */
function fakeDatabase({
  history = applied(),
  historyPresent = true,
  privileges = READ_ONLY_ROLE,
  catalog = CATALOG,
  missingTables = [],
  missingColumns = [],
  fail = null,
} = {}) {
  const statements = []
  let ended = 0
  const client = {
    async query(sql, params = []) {
      statements.push(sql)
      if (WRITE.test(sql.replace(/'[^']*'/g, "''"))) throw new Error(`the check must not write: ${sql}`)
      if (fail && fail.when(sql)) throw fail.error
      const rows = (r) => ({ rows: r })
      if (/^(BEGIN|ROLLBACK|SET LOCAL)/.test(sql)) return rows([])
      if (sql.includes('set_config(\'search_path\'')) return rows([{}])
      if (sql === PRIVILEGE_AUDIT_SQL) return rows([privileges])
      if (sql.includes("to_regclass('public._prisma_migrations')")) return rows([{ present: historyPresent }])
      if (sql === HISTORY_SQL || sql.includes('FROM _prisma_migrations')) return rows(history)
      if (sql.includes('unnest($1::text[]) AS t')) {
        return rows(params[0].map((name) => ({ name, present: !missingTables.includes(name) })))
      }
      if (sql.includes('unnest($1::text[], $2::text[])')) {
        const [ts, cs] = params
        return rows(ts.map((t, i) => ({ table_name: t, column_name: cs[i] })).filter((r) => !missingColumns.includes(`${r.table_name}.${r.column_name}`)))
      }
      if (sql.includes('FROM pg_indexes')) return rows(params[0].map((indexname) => ({ indexname })))
      for (const [kind, q] of Object.entries(CATALOG_QUERIES)) if (sql === q) return rows(catalog[kind])
      throw new Error(`unexpected statement: ${sql.slice(0, 80)}`)
    },
    async end() {
      ended += 1
    },
  }
  return { client, statements, ended: () => ended }
}

function run(db, over = {}) {
  const logs = []
  const calls = { connect: 0, expected: 0, prisma: 0 }
  const promise = runProductionSchemaCheck({
    env: { PRODUCTION_DATABASE_READONLY_URL: URL_, GITHUB_SHA: SHA, ...over.env },
    root: ROOT,
    connect: over.connect ?? (async () => {
      calls.connect += 1
      return db.client
    }),
    expectedCatalog: over.expectedCatalog ?? (async () => {
      calls.expected += 1
      return clone(CATALOG)
    }),
    prismaStatus: over.prismaStatus ?? (async () => {
      calls.prisma += 1
      return { exitCode: 'prismaExit' in over ? over.prismaExit : 0 }
    }),
    timeoutMs: over.timeoutMs ?? 10_000,
    log: (line) => logs.push(line),
  })
  return promise.then((report) => ({ report, logs, calls }))
}
const codes = (report) => report.blockers.map((b) => b.code)

describe('Database Compatibility Check: each outcome', () => {
  it('1. compatible → permitted (exit 0), read-only statements only, connection closed', async () => {
    const db = fakeDatabase()
    const { report, calls } = await run(db)
    assert.equal(report.verdict, 'compatible', JSON.stringify(report.blockers))
    assert.equal(report.completed, true)
    assert.deepEqual(report.migrations.pending, [])
    assert.equal(report.migrations.applied, LOCAL.length)
    assert.deepEqual(calls, { connect: 1, expected: 1, prisma: 1 })
    assert.match(db.statements[0], /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY$/)
    assert.equal(db.statements.at(-1), 'ROLLBACK')
    assert.equal(db.ended(), 1)
  })

  it('2. one pending migration → blocked, named', async () => {
    const { report } = await run(fakeDatabase({ history: applied(LOCAL.slice(0, -1)) }), { prismaExit: 1 })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(report.migrations.pending, [LOCAL.at(-1).name])
    assert.ok(codes(report).includes('pending_migrations'))
  })

  it('3. several pending migrations (the production state of 2027-01-01) → blocked, all named', async () => {
    const { report } = await run(fakeDatabase({ history: applied(LOCAL.slice(0, -4)) }), { prismaExit: 1 })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(report.migrations.pending, LOCAL.slice(-4).map((m) => m.name))
    assert.match(report.blockers.find((b) => b.code === 'pending_migrations').detail, /^4 pending: /)
  })

  it('4. a failed (started, unfinished) migration → blocked', async () => {
    const history = applied()
    history.at(-1).finished = false
    const { report } = await run(fakeDatabase({ history }), { prismaExit: 1 })
    assert.equal(report.verdict, 'blocked')
    assert.ok(codes(report).includes('failed_migrations'))
  })

  it('5. divergent history (production has a migration this commit lacks) → blocked even though Prisma says up to date', async () => {
    const history = [...applied(), { migration_name: '20991231000000_only_in_production', checksum: 'x', finished: true, rolled_back: false }]
    const { report } = await run(fakeDatabase({ history }), { prismaExit: 0 })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['divergent_history'])
  })

  it('6. a missing table → blocked (required object and catalog)', async () => {
    const catalog = clone(CATALOG)
    catalog.relations = catalog.relations.filter((r) => r.name !== 'market_data_coverage')
    const { report } = await run(fakeDatabase({ catalog, missingTables: ['market_data_coverage'] }))
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['missing_required_objects', 'schema_mismatch'])
    assert.match(report.blockers[1].detail, /missing relation market_data_coverage/)
  })

  it('7. a missing column → blocked', async () => {
    const catalog = clone(CATALOG)
    catalog.columns = catalog.columns.filter((c) => c.col !== 'outcome_url')
    const { report } = await run(fakeDatabase({ catalog, missingColumns: ['wsb_banbets.outcome_url'] }))
    assert.equal(report.verdict, 'blocked')
    assert.ok(REQUIRED_SCHEMA_OBJECTS.columns.some(([t, c]) => `${t}.${c}` === 'wsb_banbets.outcome_url'))
    assert.match(report.blockers.map((b) => b.detail).join('\n'), /column wsb_banbets\.outcome_url/)
  })

  it('…an object defined differently (a column type) → blocked', async () => {
    const catalog = clone(CATALOG)
    catalog.columns[1].type = 'character varying(20)'
    const { report } = await run(fakeDatabase({ catalog }))
    assert.deepEqual(codes(report), ['schema_mismatch'])
    assert.match(report.blockers[0].detail, /different column wsb_banbets\.outcome_url \(type\)/)
  })

  it('8. database unavailable → blocked', async () => {
    const err = Object.assign(new Error(`connect ECONNREFUSED aws-0-us-east-1.pooler.supabase.com:5432`), { code: 'ECONNREFUSED' })
    const { report, calls } = await run(null, { connect: async () => { throw err } })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['connection_failed'])
    assert.equal(calls.prisma, 0, 'no second opinion without a first one')
  })

  it('9. missing credentials → blocked before anything connects or builds', async () => {
    const { report, calls } = await run(null, { env: { PRODUCTION_DATABASE_READONLY_URL: '' } })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['missing_credentials'])
    assert.deepEqual(calls, { connect: 0, expected: 0, prisma: 0 })
  })

  it('…a credential that is not a postgres URL → blocked, and the value is not echoed', async () => {
    const { report } = await run(null, { env: { PRODUCTION_DATABASE_READONLY_URL: `mysql://u:${PASSWORD}@h/db` } })
    assert.deepEqual(codes(report), ['invalid_credentials'])
    assert.doesNotMatch(JSON.stringify(report), new RegExp(PASSWORD))
  })

  it('10. timeout → blocked, and resources registered so far are released', async () => {
    let released = false
    const { report } = await run(null, {
      timeoutMs: 100,
      expectedCatalog: async ({ onResource }) => {
        onResource(() => {
          released = true
        })
        return clone(CATALOG)
      },
      connect: () => new Promise(() => {}),
    })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['timeout'])
    assert.equal(report.completed, false)
    assert.equal(released, true)
  })

  it('…a statement or lock timeout in the database → blocked as a timeout', async () => {
    const error = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
    const { report } = await run(fakeDatabase({ fail: { when: (sql) => sql === HISTORY_SQL, error } }))
    assert.deepEqual(codes(report), ['timeout'])
  })

  it('11. an unexpected database error → blocked', async () => {
    const error = Object.assign(new Error('internal error'), { code: 'XX000' })
    const { report } = await run(fakeDatabase({ fail: { when: (sql) => sql === CATALOG_QUERIES.indexes, error } }))
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['unexpected_error'])
  })

  it('…an exception anywhere (a bug) → blocked, never compatible', async () => {
    const { report } = await run(fakeDatabase(), { prismaStatus: async () => { throw new TypeError('boom') } })
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['unexpected_error'])
  })

  it('authentication, TLS and permission failures → blocked, each named', async () => {
    for (const [code, expected] of [['28P01', 'authentication_failed'], ['SELF_SIGNED_CERT_IN_CHAIN', 'tls_failed'], ['42501', 'permission_denied']]) {
      const err = Object.assign(new Error(`failed for user "schema_checker.abcdefghijklmnop"`), { code })
      const { report } = await run(null, { connect: async () => { throw err } })
      assert.deepEqual(codes(report), [expected], code)
      assert.doesNotMatch(JSON.stringify(report), /abcdefghijklmnop/, 'the project ref is scrubbed')
    }
  })

  it('history hidden by row-level security (0 rows) → blocked with the reason', async () => {
    const { report } = await run(fakeDatabase({ history: [] }), { prismaExit: 1 })
    assert.equal(report.verdict, 'blocked')
    assert.ok(codes(report).includes('history_unreadable'))
    assert.equal(report.migrations.applied, null, 'unknown, not zero')
  })

  it('no history table → blocked', async () => {
    const { report } = await run(fakeDatabase({ historyPresent: false, history: [] }), { prismaExit: 1 })
    assert.ok(codes(report).includes('history_missing'))
  })

  it('a credential that can write (the owner URL) → blocked even though the schema is compatible', async () => {
    const owner = { ...READ_ONLY_ROLE, create_in_public: true, writable_relations: 113, readable_relations: 113 }
    const { report } = await run(fakeDatabase({ privileges: owner }))
    assert.equal(report.verdict, 'blocked')
    assert.deepEqual(codes(report), ['not_read_only'])
  })

  it('Prisma disagreeing (exit 1), or not finishing, → blocked', async () => {
    assert.deepEqual(codes((await run(fakeDatabase(), { prismaExit: 1 })).report), ['prisma_status_not_up_to_date'])
    assert.deepEqual(codes((await run(fakeDatabase(), { prismaExit: null })).report), ['prisma_status_not_up_to_date'])
  })

  it('the expected schema cannot be built (no Docker) → blocked before production is contacted', async () => {
    const { report, calls } = await run(fakeDatabase(), { expectedCatalog: async () => { throw new Error('docker run could not start') } })
    assert.deepEqual(codes(report), ['expected_schema_unavailable'])
    assert.equal(calls.connect, 0)
  })

  it('14. the checker sends no write: every statement against production is a read or transaction control', async () => {
    const db = fakeDatabase()
    await run(db)
    assert.ok(db.statements.length > 10)
    for (const sql of db.statements) {
      assert.match(sql.trimStart(), /^(BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY|SET LOCAL \w+ = '\w+'|SELECT|ROLLBACK)/, sql.slice(0, 60))
    }
  })
})

describe('Database Compatibility Check: the credential stays secret', () => {
  it('masks user, password, host and project ref in GitHub Actions before anything else is logged', async () => {
    const { logs } = await run(fakeDatabase(), { env: { GITHUB_ACTIONS: 'true' } })
    const masks = logs.filter((l) => l.startsWith('::add-mask::')).map((l) => l.slice('::add-mask::'.length))
    for (const part of [PASSWORD, 'aws-0-us-east-1.pooler.supabase.com', 'schema_checker.abcdefghijklmnop', 'abcdefghijklmnop']) {
      assert.ok(masks.includes(part), part)
    }
    assert.ok(logs.findIndex((l) => !l.startsWith('::add-mask::')) > logs.findIndex((l) => l.startsWith('::add-mask::')))
  })

  it('scrubs secrets and URLs out of any error text', () => {
    const { secrets } = connectionTarget(URL_)
    const text = `password authentication failed for user "schema_checker.abcdefghijklmnop" at aws-0-us-east-1.pooler.supabase.com ${URL_}`
    const clean = scrub(text, secrets)
    assert.doesNotMatch(clean, /abcdefghijklmnop|pooler\.supabase|S3cret/)
    assert.match(classifyError(Object.assign(new Error(text), { code: 'XX000' }), secrets).detail, /\*\*\*/)
  })

  it('TLS: a CA certificate is verified; without one the connection is encrypted and a warning says so', () => {
    assert.deepEqual(connectionTarget(URL_, { PRODUCTION_DATABASE_CA_CERT: 'PEM' }).ssl, { ca: 'PEM', rejectUnauthorized: true })
    assert.deepEqual(connectionTarget(URL_, {}).ssl, { rejectUnauthorized: false })
    assert.equal(connectionTarget('postgresql://u:p@127.0.0.1:5432/x').ssl, false)
    assert.doesNotMatch(connectionTarget(`${URL_}?sslmode=require&connection_limit=1`).connectionString, /sslmode|connection_limit/)
  })

  it('main() exits 1 when blocked and writes the summary and outputs without the credential', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'schema-check-main-'))
    after(() => rmSync(dir, { recursive: true, force: true }))
    const summaryFile = path.join(dir, 'summary.md')
    const outputFile = path.join(dir, 'output')
    writeFileSync(summaryFile, '')
    writeFileSync(outputFile, '')
    const logs = []
    const db = fakeDatabase({ history: applied(LOCAL.slice(0, -4)) })
    const { exitCode } = await main({
      env: { PRODUCTION_DATABASE_READONLY_URL: URL_, GITHUB_SHA: SHA, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile, GITHUB_OUTPUT: outputFile },
      root: ROOT,
      connect: async () => db.client,
      expectedCatalog: async () => clone(CATALOG),
      prismaStatus: async () => ({ exitCode: 1 }),
      log: (l) => logs.push(l),
    })
    assert.equal(exitCode, 1)
    const summary = readFileSync(summaryFile, 'utf8')
    assert.match(summary, /⛔ blocked/)
    for (const m of LOCAL.slice(-4)) assert.match(summary, new RegExp(m.name))
    assert.match(summary, /Re-run failed jobs/)
    assert.match(readFileSync(outputFile, 'utf8'), /^verdict=blocked$/m)
    const everything = summary + readFileSync(outputFile, 'utf8') + logs.filter((l) => !l.startsWith('::add-mask::')).join('\n')
    assert.doesNotMatch(everything, /S3cret|abcdefghijklmnop|pooler\.supabase/)
    assert.ok(logs.some((l) => l.startsWith('::error title=Database Compatibility Check::pending_migrations')))
  })
})

describe('Deploy Production: the hooks', () => {
  const HOOKS = {
    RENDER_API_DEPLOY_HOOK_URL: 'https://api.render.com/deploy/srv-api?key=apikey123',
    RENDER_WORKER_DEPLOY_HOOK_URL: 'https://api.render.com/deploy/srv-worker?key=workerkey456',
  }
  const env = { GITHUB_SHA: SHA, ...HOOKS }
  const compatible = async () => ({ verdict: 'compatible', blockers: [] })
  const blocked = async () => ({ verdict: 'blocked', blockers: [{ code: 'pending_migrations', detail: '4 pending' }] })

  function fakeFetch(status = 200) {
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(url)
      return { ok: status >= 200 && status < 300, status }
    }
    return { fetchImpl, calls }
  }

  it('13/1. compatible and still main\'s head → API hook, then Worker hook, both pinned to the commit', async () => {
    const { fetchImpl, calls } = fakeFetch()
    const result = await deployProduction({ env, check: compatible, currentHead: async () => SHA, fetchImpl, log: () => {} })
    assert.equal(result.outcome, 'deployed')
    assert.equal(result.exitCode, 0)
    assert.deepEqual(calls, [hookUrl(HOOKS.RENDER_API_DEPLOY_HOOK_URL, SHA), hookUrl(HOOKS.RENDER_WORKER_DEPLOY_HOOK_URL, SHA)])
    assert.equal(new URL(calls[0]).searchParams.get('ref'), SHA)
    assert.equal(new URL(calls[0]).searchParams.get('key'), 'apikey123', 'the existing key is kept')
  })

  it('15. the recheck blocks → no hook is called, exit 1', async () => {
    const { fetchImpl, calls } = fakeFetch()
    const result = await deployProduction({ env, check: blocked, currentHead: async () => SHA, fetchImpl, log: () => {} })
    assert.equal(result.outcome, 'blocked')
    assert.equal(result.exitCode, 1)
    assert.deepEqual(calls, [])
  })

  it('15. the recheck throws or returns nothing → no hook is called', async () => {
    for (const check of [async () => { throw new Error('boom') }, async () => undefined]) {
      const { fetchImpl, calls } = fakeFetch()
      const result = await deployProduction({ env, check, currentHead: async () => SHA, fetchImpl, log: () => {} })
      assert.equal(result.exitCode, 1)
      assert.deepEqual(calls, [])
    }
  })

  it('15. the real check with no database credential → no hook is called', async () => {
    const { fetchImpl, calls } = fakeFetch()
    const result = await deployProduction({
      env,
      check: (args) => runProductionSchemaCheck({ ...args, env: { GITHUB_SHA: SHA }, expectedCatalog: async () => clone(CATALOG) }),
      currentHead: async () => SHA,
      fetchImpl,
      log: () => {},
    })
    assert.equal(result.outcome, 'blocked')
    assert.deepEqual(result.report.blockers.map((b) => b.code), ['missing_credentials'])
    assert.deepEqual(calls, [])
  })

  it('a commit overtaken by a newer push deploys nothing (exit 0); an unreadable head fails (exit 1)', async () => {
    const { fetchImpl, calls } = fakeFetch()
    const superseded = await deployProduction({ env, check: compatible, currentHead: async () => 'b'.repeat(40), fetchImpl, log: () => {} })
    assert.deepEqual([superseded.outcome, superseded.exitCode], ['superseded', 0])
    const unknown = await deployProduction({ env, check: compatible, currentHead: async () => { throw new Error('network') }, fetchImpl, log: () => {} })
    assert.deepEqual([unknown.outcome, unknown.exitCode], ['failed', 1])
    assert.deepEqual(calls, [])
  })

  it('missing hook secrets or commit → fails before the check, no hook called', async () => {
    let checked = false
    const check = async () => {
      checked = true
      return { verdict: 'compatible' }
    }
    const { fetchImpl, calls } = fakeFetch()
    for (const e of [{ GITHUB_SHA: SHA }, { ...HOOKS }, { ...env, RENDER_WORKER_DEPLOY_HOOK_URL: 'not a url' }]) {
      const result = await deployProduction({ env: e, check, currentHead: async () => SHA, fetchImpl, log: () => {} })
      assert.equal(result.exitCode, 1)
    }
    assert.equal(checked, false)
    assert.deepEqual(calls, [])
  })

  it('Render refusing the API hook → the Worker hook is not called, exit 1', async () => {
    const { fetchImpl, calls } = fakeFetch(500)
    const result = await deployProduction({ env, check: compatible, currentHead: async () => SHA, fetchImpl, log: () => {} })
    assert.deepEqual([result.outcome, result.exitCode], ['failed', 1])
    assert.equal(calls.length, 1)
    assert.match(calls[0], /srv-api/)
  })

  it('hook URLs are masked in GitHub Actions and never logged', async () => {
    const logs = []
    const { fetchImpl } = fakeFetch()
    await deployProduction({ env: { ...env, GITHUB_ACTIONS: 'true' }, check: compatible, currentHead: async () => SHA, fetchImpl, log: (l) => logs.push(l) })
    assert.ok(logs.includes(`::add-mask::${HOOKS.RENDER_API_DEPLOY_HOOK_URL}`))
    assert.doesNotMatch(logs.filter((l) => !l.startsWith('::add-mask::')).join('\n'), /apikey123|workerkey456/)
  })
})
