#!/usr/bin/env node
/**
 * `prisma migrate <command>` inside the migration's share of the connection
 * budget (docs/RELIABILITY.md, "Database connections — the budget").
 *
 * Why this exists: the runtime pool is sized per SERVICE_ROLE by
 * src/config/databasePool.ts, but the Prisma CLI never loads that module — it
 * reads the raw DATABASE_URL. A migration runs against the same 15-slot
 * Supabase session pooler while the old and the new instances of both services
 * may hold 12 slots, so it has to stay inside the 3-slot reserve and must not
 * sit on a dead socket holding one of them. This wrapper appends the defaults
 * below to DATABASE_URL — only the ones the URL does not already set, appended
 * and never re-serialized, exactly like resolvePrismaPool — and then runs the
 * CLI with that URL:
 *
 *   connection_limit    1   the schema engine works on a single connection;
 *                           pinned so nothing can size it from the host's CPUs
 *   pool_timeout       20s
 *   connect_timeout    10s
 *   socket_timeout    600s  one migration statement — a large index build can
 *                           take minutes. Put a larger socket_timeout in that
 *                           shell's DATABASE_URL for an exceptional migration.
 *
 * The URL is never printed, only the effective values. When DATABASE_URL is not
 * in the environment it is read from the same .env files the Prisma CLI loads,
 * so a local run is pinned too; a variable already in the environment wins,
 * as it does for Prisma.
 *
 * Usage: node scripts/prisma-migrate.mjs <deploy|status> [extra prisma args]
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import dotenv from 'dotenv'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRISMA_CLI = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js')

/** Prisma URL parameters for `prisma migrate` (seconds, except connection_limit). */
export const MIGRATE_POOL = Object.freeze({
  connection_limit: 1,
  pool_timeout: 20,
  connect_timeout: 10,
  socket_timeout: 600,
})

/**
 * Append every default the URL does not already set. Same contract as
 * resolvePrismaPool in src/config/databasePool.ts (a parity test keeps the two
 * identical): existing text reaches Prisma byte for byte, an explicit parameter
 * wins, an unset URL stays unset and an unparseable one is returned untouched
 * for Prisma to reject — this script must never be where a URL gets logged.
 */
export function appendPoolDefaults(databaseUrl, defaults) {
  const effective = Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, String(v)]))

  if (!databaseUrl || databaseUrl.trim().length === 0) return { url: undefined, effective }

  let present
  try {
    present = new URL(databaseUrl).searchParams
  } catch {
    return { url: databaseUrl, effective }
  }

  const missing = []
  for (const key of Object.keys(defaults)) {
    const value = present.get(key)
    if (value !== null && value.trim().length > 0) {
      effective[key] = value
    } else if (!present.has(key)) {
      missing.push(`${key}=${defaults[key]}`)
    }
  }
  if (missing.length === 0) return { url: databaseUrl, effective }

  const hashAt = databaseUrl.indexOf('#')
  const base = hashAt === -1 ? databaseUrl : databaseUrl.slice(0, hashAt)
  const fragment = hashAt === -1 ? '' : databaseUrl.slice(hashAt)
  const separator = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&'
  return { url: `${base}${separator}${missing.join('&')}${fragment}`, effective }
}

/** One log line, no host, no credentials. */
export function describeMigratePool(effective) {
  return (
    `[prisma-migrate] pool connection_limit=${effective.connection_limit} ` +
    `pool_timeout=${effective.pool_timeout}s connect_timeout=${effective.connect_timeout}s ` +
    `socket_timeout=${effective.socket_timeout}s`
  )
}

/** DATABASE_URL from the .env files the Prisma CLI reads (project root, then prisma/). */
function databaseUrlFromDotenv(root) {
  for (const file of [path.join(root, '.env'), path.join(root, 'prisma', '.env')]) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue // no such file
    }
    const value = dotenv.parse(text).DATABASE_URL
    if (value) return value
  }
  return undefined
}

/**
 * Runs `prisma migrate ...args` with the pinned URL and resolves with its exit
 * code. SIGINT/SIGTERM are passed on to the CLI and the wrapper waits for it,
 * so a platform stop never leaves an orphaned migration holding a slot.
 */
export function runPrismaMigrate(
  args,
  { env = process.env, cli = PRISMA_CLI, root = ROOT, log = console.log } = {},
) {
  const databaseUrl = env.DATABASE_URL || databaseUrlFromDotenv(root)
  const { url, effective } = appendPoolDefaults(databaseUrl, MIGRATE_POOL)
  if (url === undefined) log('[prisma-migrate] DATABASE_URL is not set; prisma will report it')
  else log(describeMigratePool(effective))

  const childEnv = url === undefined ? env : { ...env, DATABASE_URL: url }

  return new Promise((resolve) => {
    let settled = false
    const forward = (signal) => {
      if (!child.killed) child.kill(signal)
    }
    const finish = (code) => {
      if (settled) return
      settled = true
      process.off('SIGINT', forward)
      process.off('SIGTERM', forward)
      resolve(code)
    }

    const child = spawn(process.execPath, [cli, 'migrate', ...args], {
      cwd: root,
      stdio: 'inherit',
      env: childEnv,
    })
    process.on('SIGINT', forward)
    process.on('SIGTERM', forward)

    child.on('error', (err) => {
      console.error(`[prisma-migrate] could not run prisma: ${err.message}`)
      finish(1)
    })
    child.on('exit', (code) => finish(code ?? 1))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error('usage: node scripts/prisma-migrate.mjs <deploy|status> [prisma args]')
    process.exit(2)
  }
  process.exitCode = await runPrismaMigrate(args)
}
