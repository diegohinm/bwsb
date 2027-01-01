#!/usr/bin/env node
/**
 * `npm run test:integration`: the whole integration suite in two passes, with
 * nothing skipped.
 *
 *  1. Supabase TEST project: every `src/**\/__integration__/*.test.ts` that does
 *     NOT import requireDisposableDatabase.js, with the environment as given.
 *     requireTestDatabase.ts refuses anything but the dedicated TEST project.
 *
 *  2. Disposable PostgreSQL: the files that DO import it (append-only fixtures,
 *     or assertions that need empty tables, so they can never run on a shared
 *     database). This script starts a throwaway `postgres:16-alpine` container
 *     on 127.0.0.1, applies every prisma/migrations/<name>/migration.sql in
 *     Prisma's order (psql, one transaction per migration, as Prisma applies
 *     them), runs those files against it and removes the container whatever
 *     happens. It never touches the TEST project or any other database.
 *
 * Both passes always run; the exit code is 1 if either failed. Docker is
 * required for pass 2: without it pass 2 FAILS. It is never skipped.
 * The one exception is the global switch: RUN_TESTS=false in .env.docker runs
 * nothing and exits 77 (scripts/test-control.mjs), which no caller counts as a pass.
 *
 * `--only=supabase` or `--only=disposable` runs a single pass.
 * `--files=<substring>` runs only the files whose name contains it (still in
 * its own pass and, for disposable files, its own fresh database).
 * The container's password is random, and neither it nor any URL is printed.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const POSTGRES_IMAGE = 'postgres:16-alpine'

/** The import that sends a file to pass 2 (src/__integration__/requireDisposableDatabase.ts). */
const DISPOSABLE_IMPORT = /^\s*import\s+["']\.\/requireDisposableDatabase\.js["'];?\s*$/m

/**
 * Supabase's API roles, so the migrations' RLS and REVOKE statements act on
 * grants that exist, as they do on the real project. The tests connect as the
 * superuser and are not affected.
 */
const SUPABASE_ROLES_SQL = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
`

/** Every integration test file, as forward-slash paths relative to the project root, sorted. */
export function findIntegrationFiles(root = ROOT) {
  return readdirSync(path.join(root, 'src'), { recursive: true })
    .map(String)
    .filter((rel) => /(^|[\\/])__integration__[\\/][^\\/]+\.test\.ts$/.test(rel))
    .map((rel) => `src/${rel.split(path.sep).join('/')}`)
    .sort()
}

/** Split files into the two passes by whether they import requireDisposableDatabase.js. */
export function partitionIntegrationFiles(
  files,
  read = (file) => readFileSync(path.join(ROOT, file), 'utf8'),
) {
  const supabase = []
  const disposable = []
  for (const file of files) (DISPOSABLE_IMPORT.test(read(file)) ? disposable : supabase).push(file)
  return { supabase, disposable }
}

/** Migration directories in the order Prisma applies them. */
export function migrationNames(root = ROOT) {
  return readdirSync(path.join(root, 'prisma', 'migrations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

/**
 * The environment of pass 2. Everything that could reach a real service is
 * replaced: the database is the container, Supabase is an unroutable local
 * address (these files never call it, and requireTestDatabase.ts needs the
 * variables set), providers are the mocks and paid-provider keys are blank.
 * Set-but-empty also stops dotenv filling them from a .env file.
 */
export function disposableEnvironment(base, databaseUrl) {
  return {
    ...base,
    NODE_ENV: 'test',
    TEST_DATABASE: 'true',
    COMMUNITY_DISPOSABLE: 'true',
    DATABASE_URL: databaseUrl,
    SUPABASE_URL: 'http://127.0.0.1:9',
    SUPABASE_SERVICE_ROLE_KEY: 'disposable-database-has-no-supabase',
    MARKET_DATA_PROVIDER: 'mock',
    SOCIAL_DATA_PROVIDER: 'mock',
    DATABENTO_API_KEY: '',
    MINDCASE_API_KEY: '',
  }
}

function docker(args, options = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8', ...options })
  if (result.error) throw new Error(`docker ${args[0]} could not start: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`docker ${args[0]} exited ${result.status}: ${(result.stderr || result.stdout || '').trim()}`)
  }
  return (result.stdout || '').trim()
}

function psql(container, sql) {
  docker(
    ['exec', '-i', container, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '--single-transaction',
      '-U', 'postgres', '-d', 'postgres', '-f', '-'],
    { input: sql },
  )
}

/**
 * A throwaway PostgreSQL on 127.0.0.1 with every migration of `root` applied
 * from the SQL files (no Prisma history table). Pass 2 runs its tests on it;
 * scripts/check-production-schema.mjs reads the catalog the migrations produce
 * from it (with the production major as `image`). Call `remove()` when done.
 */
export async function startDisposableDatabase({ image = POSTGRES_IMAGE, root = ROOT } = {}) {
  const name = `bwsb-integration-pg-${process.pid}-${randomBytes(3).toString('hex')}`
  const password = randomBytes(18).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '--label', 'yolopulse.integration=disposable',
    '--env', `POSTGRES_PASSWORD=${password}`, '--publish', '127.0.0.1::5432',
    '--tmpfs', '/var/lib/postgresql/data', image])
  const remove = () => spawnSync('docker', ['rm', '--force', name], { stdio: 'ignore' })
  try {
    // The image's init step runs a socket-only server first; TCP on 127.0.0.1
    // answers only once the real server is up.
    let ready = false
    for (let attempt = 0; attempt < 60 && !ready; attempt++) {
      ready = spawnSync('docker', ['exec', name, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres']).status === 0
      if (!ready) await sleep(1000)
    }
    if (!ready) throw new Error('the disposable PostgreSQL did not become ready within 60 s')
    const port = Number(docker(['port', name, '5432/tcp']).split('\n')[0].split(':').pop())
    if (!Number.isInteger(port) || port <= 0) throw new Error('could not read the disposable PostgreSQL port')
    psql(name, SUPABASE_ROLES_SQL)
    const names = migrationNames(root)
    for (const migration of names) {
      try {
        psql(name, readFileSync(path.join(root, 'prisma', 'migrations', migration, 'migration.sql'), 'utf8'))
      } catch (err) {
        throw new Error(`migration ${migration} failed on the disposable database: ${err.message}`, { cause: err })
      }
    }
    return {
      name,
      port,
      migrations: names.length,
      url: `postgresql://postgres:${password}@127.0.0.1:${port}/postgres?sslmode=disable`,
      remove,
    }
  } catch (err) {
    remove()
    throw err
  }
}

function runTests(files, env) {
  const tsx = createRequire(import.meta.url).resolve('tsx/cli')
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsx, '--test', '--test-concurrency=1', ...files], {
      cwd: ROOT,
      env,
      stdio: 'inherit',
    })
    child.on('error', (err) => {
      console.error(`[integration] could not start the test runner: ${err.message}`)
      resolve(1)
    })
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

async function main(argv) {
  const only = argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
  if (only && only !== 'supabase' && only !== 'disposable') {
    console.error('[integration] --only must be "supabase" or "disposable"')
    return 1
  }
  const subset = argv.find((arg) => arg.startsWith('--files='))?.slice('--files='.length)
  const { supabase, disposable } = partitionIntegrationFiles(
    findIntegrationFiles().filter((file) => !subset || path.basename(file).includes(subset)),
  )
  const results = []

  if (only !== 'disposable' && supabase.length > 0) {
    console.log(`\n[integration] pass 1: Supabase TEST project, ${supabase.length} files`)
    results.push(['supabase', await runTests(supabase, process.env)])
  }

  if (only !== 'supabase' && disposable.length > 0) {
    console.log(`\n[integration] pass 2: disposable PostgreSQL (${POSTGRES_IMAGE}), ${disposable.length} files`)
    let database = null
    const cleanUp = () => database?.remove()
    const onSignal = (signal) => {
      cleanUp()
      process.exit(signal === 'SIGINT' ? 130 : 143)
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    try {
      database = await startDisposableDatabase()
      console.log(`[integration] container ${database.name} on 127.0.0.1:${database.port}, ${database.migrations} migrations applied`)
      results.push(['disposable', await runTests(disposable, disposableEnvironment(process.env, database.url))])
    } catch (err) {
      console.error(`[integration] pass 2 could not run: ${err.message}`)
      results.push(['disposable', 1])
    } finally {
      cleanUp()
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
  }

  if (results.length === 0) {
    console.error('[integration] no integration test files found')
    return 1
  }
  console.log(`\n[integration] ${results.map(([pass, code]) => `${pass}: ${code === 0 ? 'PASS' : `FAIL (exit ${code})`}`).join(', ')}`)
  return results.every(([, code]) => code === 0) ? 0 : 1
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  // RUN_TESTS=false in .env.docker: prints "Tests skipped: RUN_TESTS=false" and
  // exits 77 before any container starts. Only here, never at import time.
  await import('./test-control.mjs')
  process.exitCode = await main(process.argv.slice(2))
}
