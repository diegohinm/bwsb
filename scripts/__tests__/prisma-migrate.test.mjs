/**
 * scripts/prisma-migrate.mjs: `prisma migrate` inside the connection budget.
 *
 * No database and no real Prisma CLI: the end-to-end cases run the wrapper
 * against a fake CLI that only reports what it was given.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { MIGRATE_POOL, appendPoolDefaults, describeMigratePool, runPrismaMigrate } from '../prisma-migrate.mjs'
import {
  CONNECTION_RESERVE,
  PRISMA_POOL_DEFAULTS,
  connectionBudget,
  resolvePrismaPool,
} from '../../src/config/databasePool.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Synthetic — never a real host or password. */
const BASE = 'postgresql://postgres.ref:p%40ss$word!@pooler.example.invalid:5432/postgres'

const pinned = (url) => Object.fromEntries(new URL(url).searchParams)

describe('appendPoolDefaults', () => {
  it('pins every migration parameter on a bare URL', () => {
    const { url, effective } = appendPoolDefaults(BASE, MIGRATE_POOL)
    assert.ok(url.startsWith(`${BASE}?`), 'existing text must not be re-serialized')
    assert.deepEqual(pinned(url), {
      connection_limit: '1',
      pool_timeout: '20',
      connect_timeout: '10',
      socket_timeout: '600',
    })
    assert.equal(effective.connection_limit, '1')
  })

  it('lets a parameter already in DATABASE_URL win (e.g. a longer socket_timeout)', () => {
    const explicit = `${BASE}?sslmode=require&socket_timeout=3600`
    const { url, effective } = appendPoolDefaults(explicit, MIGRATE_POOL)
    assert.ok(url.startsWith(`${explicit}&`))
    assert.equal(url.match(/socket_timeout=/g).length, 1, 'no duplicate parameter')
    assert.equal(effective.socket_timeout, '3600')
    assert.match(url, /connection_limit=1/)
  })

  it('behaves exactly like resolvePrismaPool for the same defaults', () => {
    const urls = [
      undefined,
      '   ',
      'not a url',
      BASE,
      `${BASE}?`,
      `${BASE}#frag`,
      `${BASE}?sslmode=require&options=-c%20search_path%3Dpublic&connection_limit=7`,
      `${BASE}?connection_limit=1&pool_timeout=5&connect_timeout=5&socket_timeout=9`,
      `${BASE}?pool_timeout=`,
    ]
    for (const role of ['api', 'worker', 'all']) {
      for (const url of urls) {
        assert.deepEqual(
          appendPoolDefaults(url, PRISMA_POOL_DEFAULTS[role]),
          resolvePrismaPool(url, role),
          `role=${role} url#${urls.indexOf(url)}`,
        )
      }
    }
  })

  it('describes the pool without the host or the password', () => {
    const line = describeMigratePool(appendPoolDefaults(BASE, MIGRATE_POOL).effective)
    assert.match(line, /connection_limit=1 .*socket_timeout=600s/)
    assert.doesNotMatch(line, /pooler\.example|p%40ss|postgres\.ref/)
  })
})

describe('migration connection budget', () => {
  it('fits the reserve the budget keeps free, alongside an overlapping deploy', () => {
    assert.ok(MIGRATE_POOL.connection_limit <= CONNECTION_RESERVE)
    const b = connectionBudget()
    assert.ok(b.overlappingDeploy + MIGRATE_POOL.connection_limit <= b.poolSize)
  })

  it('bounds every wait and every statement', () => {
    for (const key of ['pool_timeout', 'connect_timeout', 'socket_timeout']) {
      assert.ok(Number.isFinite(MIGRATE_POOL[key]) && MIGRATE_POOL[key] > 0, key)
    }
  })

  it('is the only way package.json runs prisma migrate deploy/status', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
    assert.equal(scripts['db:setup'], 'node scripts/prisma-migrate.mjs deploy')
    assert.equal(scripts['prisma:migrate:deploy'], 'node scripts/prisma-migrate.mjs deploy')
    assert.equal(scripts['prisma:status'], 'node scripts/prisma-migrate.mjs status')
    const direct = Object.entries(scripts)
      .filter(([, command]) => /\bprisma\s+migrate\s+(deploy|status)\b/.test(command))
      .map(([name]) => name)
    assert.deepEqual(direct, [], 'these bypass the pinned migration pool')
  })
})

describe('runPrismaMigrate (fake CLI)', () => {
  let dir
  let cli
  let out

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'bwsb-prisma-migrate-'))
    cli = path.join(dir, 'fake-prisma.mjs')
    out = path.join(dir, 'received.json')
    writeFileSync(
      cli,
      [
        "import { writeFileSync } from 'node:fs'",
        'writeFileSync(process.env.FAKE_OUT, JSON.stringify({',
        '  args: process.argv.slice(2),',
        '  url: process.env.DATABASE_URL ?? null,',
        '}))',
        "if (process.env.FAKE_HANG === '1') setInterval(() => {}, 1000)",
        'else process.exit(Number(process.env.FAKE_EXIT ?? 0))',
      ].join('\n'),
    )
  })

  after(() => rmSync(dir, { recursive: true, force: true }))

  /** process.env minus DATABASE_URL (the runner's own value must play no part). */
  function baseEnv(extra) {
    const env = { ...process.env, FAKE_OUT: out, ...extra }
    if (!('DATABASE_URL' in extra)) delete env.DATABASE_URL
    return env
  }

  async function run(args, { env, root = dir }) {
    const lines = []
    rmSync(out, { force: true })
    const code = await runPrismaMigrate(args, { env, cli, root, log: (l) => lines.push(l) })
    return { code, lines, received: JSON.parse(readFileSync(out, 'utf8')) }
  }

  it('hands the CLI the pinned URL and the migrate command, and never logs the URL', async () => {
    const { code, lines, received } = await run(['deploy'], { env: baseEnv({ DATABASE_URL: BASE }) })
    assert.equal(code, 0)
    assert.deepEqual(received.args, ['migrate', 'deploy'])
    assert.ok(received.url.startsWith(`${BASE}?`))
    assert.equal(pinned(received.url).connection_limit, '1')
    assert.equal(pinned(received.url).socket_timeout, '600')
    assert.equal(lines.length, 1)
    assert.doesNotMatch(lines[0], /pooler\.example|p%40ss|postgres\.ref/)
  })

  it("propagates the CLI's exit code (a failed migration fails the deploy)", async () => {
    const { code, received } = await run(['status'], {
      env: baseEnv({ DATABASE_URL: BASE, FAKE_EXIT: '3' }),
    })
    assert.equal(code, 3)
    assert.deepEqual(received.args, ['migrate', 'status'])
  })

  it('pins a DATABASE_URL that only exists in .env, as the Prisma CLI would read it', async () => {
    const root = path.join(dir, 'project')
    mkdirSync(root, { recursive: true })
    writeFileSync(path.join(root, '.env'), `DATABASE_URL="${BASE}?sslmode=require"\n`)
    const { received } = await run(['deploy'], { env: baseEnv({}), root })
    assert.ok(received.url.startsWith(`${BASE}?sslmode=require&connection_limit=1`))
  })

  it('leaves an unset DATABASE_URL for Prisma to report', async () => {
    const root = path.join(dir, 'empty')
    mkdirSync(root, { recursive: true })
    const { code, lines, received } = await run(['deploy'], { env: baseEnv({}), root })
    assert.equal(code, 0)
    assert.equal(received.url, null)
    assert.match(lines[0], /DATABASE_URL is not set/)
  })

  it('passes SIGTERM on to a running CLI and waits for it, leaving no handler behind', async () => {
    const listeners = process.listenerCount('SIGTERM')
    rmSync(out, { force: true })
    const exit = runPrismaMigrate(['deploy'], {
      env: baseEnv({ DATABASE_URL: BASE, FAKE_HANG: '1' }),
      cli,
      root: dir,
      log: () => {},
    })

    // Wait until the fake CLI is up (it writes its report, then hangs).
    const deadline = Date.now() + 10_000
    while (!existsSync(out)) {
      assert.ok(Date.now() < deadline, 'fake CLI never started')
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(process.listenerCount('SIGTERM'), listeners + 1)

    process.emit('SIGTERM', 'SIGTERM') // what the platform sends at a stop
    let timer
    const code = await Promise.race([
      exit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('CLI was not stopped')), 10_000)
      }),
    ]).finally(() => clearTimeout(timer))
    assert.notEqual(code, 0, 'an interrupted migration must not report success')
    assert.equal(process.listenerCount('SIGTERM'), listeners)
  })
})
