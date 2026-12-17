/**
 * `npm run test:integration` runs every integration test, none skipped:
 * scripts/run-integration-tests.mjs sends the files that import
 * requireDisposableDatabase.js to a throwaway PostgreSQL and the rest to the
 * Supabase TEST project, and scripts/ensure-test-storage.mjs (called by
 * setup-test-db.sh) provides the avatars bucket. No database, Docker or network
 * here: the files are read as text and the Storage client is a stub.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  disposableEnvironment,
  findIntegrationFiles,
  migrationNames,
  partitionIntegrationFiles,
} from '../run-integration-tests.mjs'
import { AVATAR_BUCKET, ensureAvatarBucket } from '../ensure-test-storage.mjs'
import {
  disposableDatabaseRefusals,
  testDatabaseRefusals,
} from '../../src/__integration__/testDatabaseGuard.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8')
const files = findIntegrationFiles()

describe('integration files are split between the two passes', () => {
  it('finds the integration files, and not the unit tests beside them', () => {
    assert.ok(files.includes('src/__integration__/community.test.ts'))
    assert.ok(files.includes('src/__integration__/supabase.test.ts'))
    assert.ok(files.every((file) => /^src\/(.+\/)?__integration__\/[^/]+\.test\.ts$/.test(file)), files.join('\n'))
  })

  it('sends the append-only and empty-table tests to the disposable database', () => {
    const { supabase, disposable } = partitionIntegrationFiles(files)
    for (const file of ['communityLounge', 'dashboard', 'portfolioHistory']) {
      assert.ok(disposable.includes(`src/__integration__/${file}.test.ts`), `${file} must run on the disposable database`)
    }
    for (const file of ['community', 'supabase', 'authFlow', 'database', 'virtualPortfolio']) {
      assert.ok(supabase.includes(`src/__integration__/${file}.test.ts`), `${file} must run on the TEST project`)
    }
    assert.equal(supabase.length + disposable.length, files.length)
  })

  it('goes by the import, not by a mention in a comment', () => {
    const sources = {
      a: 'import "./requireTestDatabase.js";\nimport "./requireDisposableDatabase.js";\n',
      b: "import './requireDisposableDatabase.js'\n",
      c: '// see ./requireDisposableDatabase.js\n// import "./requireDisposableDatabase.js";\n',
    }
    assert.deepEqual(partitionIntegrationFiles(Object.keys(sources), (key) => sources[key]), {
      supabase: ['c'],
      disposable: ['a', 'b'],
    })
  })

  it('every disposable file is guarded by both checks, test database first', () => {
    for (const file of partitionIntegrationFiles(files).disposable) {
      const source = read(file)
      const test = source.indexOf('import "./requireTestDatabase.js"')
      const disposable = source.indexOf('import "./requireDisposableDatabase.js"')
      assert.ok(test >= 0 && disposable > test, `${file} must import requireTestDatabase.js, then requireDisposableDatabase.js`)
    }
  })
})

describe('no integration test is skipped', () => {
  it('no file skips or leaves a test as todo', () => {
    for (const file of files) {
      const source = read(file).replace(/\/\/[^\n]*/g, '')
      assert.doesNotMatch(source, /\.(skip|todo)\s*\(|\b(skip|todo)\s*:/, `${file} must not skip tests`)
    }
  })
})

describe('the disposable pass environment', () => {
  const base = {
    PATH: '/usr/bin',
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://postgres.abcdefghijklmnopqrst:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres',
    SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-project-service-key',
    MARKET_DATA_PROVIDER: 'databento',
    SOCIAL_DATA_PROVIDER: 'mindcase',
    DATABENTO_API_KEY: 'paid-key',
    MINDCASE_API_KEY: 'paid-key',
  }
  const local = 'postgresql://postgres:pw@127.0.0.1:55432/postgres?sslmode=disable'
  const env = disposableEnvironment(base, local)

  it('passes both integration guards', () => {
    assert.deepEqual(testDatabaseRefusals(env), [])
    assert.deepEqual(disposableDatabaseRefusals(env), [])
  })

  it('reaches neither the TEST project nor a paid provider', () => {
    assert.equal(env.DATABASE_URL, local)
    assert.doesNotMatch(env.SUPABASE_URL, /supabase\.co/)
    assert.notEqual(env.SUPABASE_SERVICE_ROLE_KEY, base.SUPABASE_SERVICE_ROLE_KEY)
    assert.equal(env.MARKET_DATA_PROVIDER, 'mock')
    assert.equal(env.SOCIAL_DATA_PROVIDER, 'mock')
    assert.equal(env.DATABENTO_API_KEY, '')
    assert.equal(env.MINDCASE_API_KEY, '')
    assert.equal(env.NODE_ENV, 'test')
    assert.equal(env.PATH, base.PATH)
  })
})

describe('the disposable database is built from the real migrations', () => {
  it('applies them in Prisma\'s order, 0_init first', () => {
    const names = migrationNames()
    assert.equal(names[0], '0_init')
    assert.deepEqual(names, [...names].sort())
    for (const name of names) read(`prisma/migrations/${name}/migration.sql`)
  })
})

describe('the TEST project gets the avatars bucket', () => {
  function stubStorage({ buckets = [], listError = null, createError = null } = {}) {
    const calls = []
    return {
      calls,
      listBuckets: async () => (listError ? { data: null, error: listError } : { data: buckets, error: null }),
      createBucket: async (...args) => {
        calls.push(args)
        return { data: createError ? null : { name: args[0] }, error: createError }
      },
    }
  }
  const quiet = () => {}

  it('uses the bucket the API uploads to', () => {
    const service = read('src/services/storage/avatarStorage.service.ts')
    assert.match(service, new RegExp(`export const AVATAR_BUCKET = "${AVATAR_BUCKET}";`))
  })

  it('creates it public when it is missing', async () => {
    const storage = stubStorage({ buckets: [{ id: 'other', name: 'other', public: false }] })
    assert.equal(await ensureAvatarBucket(storage, quiet), 'created')
    assert.deepEqual(storage.calls, [['avatars', { public: true }]])
  })

  it('leaves an existing bucket alone', async () => {
    const storage = stubStorage({ buckets: [{ id: 'avatars', name: 'avatars', public: true }] })
    assert.equal(await ensureAvatarBucket(storage, quiet), 'exists')
    assert.deepEqual(storage.calls, [])
  })

  it('accepts losing a race to another setup', async () => {
    const storage = stubStorage({ createError: { message: 'The resource already exists' } })
    assert.equal(await ensureAvatarBucket(storage, quiet), 'created')
  })

  it('fails setup when Storage refuses', async () => {
    await assert.rejects(ensureAvatarBucket(stubStorage({ listError: { message: 'Invalid JWT' } }), quiet), /list storage buckets: Invalid JWT/)
    await assert.rejects(ensureAvatarBucket(stubStorage({ createError: { message: 'permission denied' } }), quiet), /create storage bucket "avatars": permission denied/)
  })
})
