#!/usr/bin/env node
/**
 * DATABASE COMPATIBILITY CHECK — may THIS commit be deployed to production?
 *
 *   node --import tsx scripts/check-production-schema.mjs
 *
 * CI runs it twice for every push to main (.github/workflows/ci.yml): as the
 * "Database Compatibility Check" job, after every other check, and again from
 * scripts/deploy-production.mjs immediately before the Render deploy hooks.
 * Exit 0 only when production has everything this commit needs; 1 for every
 * other outcome — pending, failed or divergent migrations, a missing or
 * different object, no credential, a credential that can write, a connection,
 * TLS, permission or timeout failure, anything unexpected. docs/RELEASE.md,
 * "Database Compatibility Check".
 *
 * Steps:
 *   1. EXPECTED: build a throwaway PostgreSQL (the production major) from this
 *      commit's migration files, exactly as integration pass 2 does, and read
 *      its catalog. The only database anything is ever written to.
 *   2. PRODUCTION: one connection as the dedicated role
 *      (PRODUCTION_DATABASE_READONLY_URL), one READ ONLY REPEATABLE READ
 *      transaction, rolled back: privilege audit, Prisma's history table,
 *      checkSchemaCompatibility (the runtime gate's own check), the catalog.
 *   3. PRISMA: `prisma migrate status` (the project's pinned CLI) with the same
 *      credential, as a second opinion. Only its exit code is used — it prints
 *      the host and, on an auth failure, the user name — and 0 is required. It
 *      cannot be the only check: tested on Prisma 6.19.3, it reports "up to
 *      date" for a database with migrations this commit does not have, and for
 *      a migration whose checksum changed.
 *
 * Nothing here migrates: no `prisma migrate deploy|dev|reset|resolve`, no
 * `db push`, no DDL or DML against production. The credential, its user name,
 * password, host and database name are never printed (masked in GitHub
 * Actions, scrubbed from every error).
 *
 * Environment:
 *   PRODUCTION_DATABASE_READONLY_URL  required. postgresql://ROLE.PROJECT_REF:PASSWORD@
 *                                     aws-…pooler.supabase.com:5432/postgres (session pooler)
 *   PRODUCTION_DATABASE_CA_CERT       optional PEM (Supabase → Database → SSL certificate).
 *                                     Without it TLS is used but the certificate is not verified.
 *   SCHEMA_CHECK_POSTGRES_IMAGE       image for step 1 (default postgres:17-alpine, production's major)
 *   SCHEMA_CHECK_TIMEOUT_MS           whole check (default 300000)
 */
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import pg from 'pg'

import { checkSchemaCompatibility } from '../src/lib/schemaCompatibility.ts'
import {
  HISTORY_PRESENT_SQL,
  HISTORY_SQL,
  PRIVILEGE_AUDIT_SQL,
  catalogSize,
  compareMigrationHistory,
  compareSchemaCatalog,
  evaluateRelease,
  localMigrations,
  privilegeWarnings,
  readSchemaCatalog,
} from '../src/lib/productionSchemaCheck.ts'
import { appendPoolDefaults, MIGRATE_POOL } from './prisma-migrate.mjs'
import { startDisposableDatabase } from './run-integration-tests.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRISMA_CLI = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js')

export const DEFAULT_TIMEOUT_MS = 300_000
export const EXPECTED_SCHEMA_IMAGE = 'postgres:17-alpine'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
/** Prisma-only URL parameters that node-postgres would misread or ignore. */
const PRISMA_ONLY_PARAMS = ['sslmode', 'sslaccept', 'sslcert', 'pgbouncer', 'schema', 'statement_cache_size',
  ...Object.keys(MIGRATE_POOL)]

export class CheckTimeoutError extends Error {}

// ── The credential ───────────────────────────────────────────────────────────

/**
 * node-postgres settings for the credential, and the substrings that must
 * never appear in output. Throws (with no part of the URL in the message) when
 * it is not a postgres URL.
 */
export function connectionTarget(url, env = process.env) {
  let u
  try {
    u = new URL(url)
  } catch {
    throw new Error('PRODUCTION_DATABASE_READONLY_URL is not a valid URL')
  }
  if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') {
    throw new Error('PRODUCTION_DATABASE_READONLY_URL is not a postgres:// URL')
  }
  // The database name is not a secret (Supabase's is always "postgres"; masking
  // it would blank every mention of the word in the job log).
  const secrets = [u.username, u.password, u.hostname]
    .flatMap((part) => [part, safeDecode(part)])
    .filter((part) => part && part.length >= 3)
  // Supabase pooler user names are ROLE.PROJECT_REF: the project ref alone is sensitive too.
  for (const part of safeDecode(u.username).split('.')) if (part.length >= 8) secrets.push(part)
  const local = LOCAL_HOSTS.has(u.hostname)
  for (const param of PRISMA_ONLY_PARAMS) u.searchParams.delete(param)
  const ca = env.PRODUCTION_DATABASE_CA_CERT?.trim()
  return {
    connectionString: u.toString(),
    ssl: local ? false : ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
    local,
    tlsVerified: !local && Boolean(ca),
    secrets: [...new Set(secrets)].sort((a, b) => b.length - a.length),
  }
}

function safeDecode(part) {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

/** `text` with every secret substring replaced. */
export function scrub(text, secrets) {
  let out = String(text ?? '')
  for (const secret of secrets) out = out.split(secret).join('***')
  return out.replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://***')
}

/** A blocker code and a printable sentence for a database or network error. Never the raw URL. */
export function classifyError(err, secrets = []) {
  if (err instanceof CheckTimeoutError) return { code: 'timeout', detail: err.message }
  const code = err?.code ? String(err.code) : ''
  const message = scrub(String(err?.message ?? err).split('\n')[0], secrets).slice(0, 200)
  if (code === '28P01' || code === '28000') return { code: 'authentication_failed', detail: `authentication failed (SQLSTATE ${code})` }
  if (code === '3D000') return { code: 'connection_failed', detail: 'the database does not exist (SQLSTATE 3D000)' }
  if (code === '42501') return { code: 'permission_denied', detail: `permission denied: ${message}` }
  if (code === '57014' || code === '55P03' || code === '25P03') {
    return { code: 'timeout', detail: `the database did not answer in time (SQLSTATE ${code})` }
  }
  if (/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE)$/.test(code)) {
    return { code: 'connection_failed', detail: `the database is unreachable (${code})` }
  }
  if (code === 'ETIMEDOUT' || /timeout/i.test(message)) return { code: 'timeout', detail: `timed out: ${message}` }
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code) || /certificate|ssl|tls/i.test(message)) {
    return { code: 'tls_failed', detail: `TLS failed: ${code || message}` }
  }
  return { code: 'unexpected_error', detail: code ? `${message} (${code})` : message }
}

/** Register every secret part with the runner so no later line can print it. */
function maskSecrets(secrets, env, log) {
  if (env.GITHUB_ACTIONS !== 'true') return
  for (const secret of secrets) log(`::add-mask::${secret}`)
}

// ── Steps ────────────────────────────────────────────────────────────────────

const rowsOf = (client) => ({
  query: async (sql, params = []) => (await client.query(sql, params)).rows,
})

/** Step 1: the catalog this commit's migrations produce, from a throwaway container. */
export async function buildExpectedCatalog({ root = ROOT, env = process.env, onResource = () => {} } = {}) {
  const database = await startDisposableDatabase({ image: env.SCHEMA_CHECK_POSTGRES_IMAGE || EXPECTED_SCHEMA_IMAGE, root })
  onResource(() => database.remove())
  try {
    const client = new pg.Client({ connectionString: database.url })
    await client.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const catalog = await readSchemaCatalog(rowsOf(client))
      await client.query('ROLLBACK')
      return catalog
    } finally {
      await client.end().catch(() => {})
    }
  } finally {
    database.remove()
  }
}

/** Step 2's connection. */
export async function connectProduction(target) {
  const client = new pg.Client({
    connectionString: target.connectionString,
    ssl: target.ssl,
    application_name: 'yolopulse-schema-check',
    connectionTimeoutMillis: 15_000,
    query_timeout: 30_000,
  })
  await client.connect()
  return client
}

/** Step 2: everything read from production, in one read-only snapshot. */
export async function readProduction(client, local) {
  const db = rowsOf(client)
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query(`SET LOCAL statement_timeout = '20s'`)
    await client.query(`SET LOCAL lock_timeout = '5s'`)
    await client.query(`SET LOCAL idle_in_transaction_session_timeout = '60s'`)
    const [privileges] = await db.query(PRIVILEGE_AUDIT_SQL)
    const [{ present }] = await db.query(HISTORY_PRESENT_SQL)
    const rows = present ? await db.query(HISTORY_SQL) : []
    const compatibility = await checkSchemaCompatibility(db, { required: local.map((m) => m.name), requireHistory: true })
    const catalog = await readSchemaCatalog(db)
    return { privileges, historyPresent: present, rows, compatibility, catalog }
  } finally {
    await client.query('ROLLBACK').catch(() => {})
  }
}

/**
 * Step 3: `prisma migrate status` with the same credential, the project's own
 * CLI and the wrapper's connection limits. Output is captured, never printed;
 * resolves with the exit code (null on timeout or spawn failure).
 */
export function runPrismaStatus({ url, root = ROOT, env = process.env, timeoutMs = 90_000 } = {}) {
  const { url: pinned } = appendPoolDefaults(url, MIGRATE_POOL)
  return new Promise((resolve) => {
    let output = ''
    let settled = false
    const done = (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const pending = output.match(/^\d{14}_[A-Za-z0-9_]+$|^0_init$/gm)?.length ?? 0
      const code = output.match(/\bP\d{4}\b/)?.[0] ?? null
      resolve({ exitCode, pendingListed: pending, errorCode: code })
    }
    const child = spawn(process.execPath, [PRISMA_CLI, 'migrate', 'status'], {
      cwd: root,
      env: { ...env, DATABASE_URL: pinned, PRISMA_HIDE_UPDATE_MESSAGE: '1', CHECKPOINT_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done(null)
    }, timeoutMs)
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('error', () => done(null))
    child.on('exit', (code) => done(code ?? null))
  })
}

// ── The check ────────────────────────────────────────────────────────────────

/**
 * Run the whole check. Never throws; the verdict is "compatible" only when
 * every step completed and nothing blocks. Every dependency is injectable so
 * tests can drive each outcome without a real database.
 */
export async function runProductionSchemaCheck({
  env = process.env,
  root = ROOT,
  sha = env.GITHUB_SHA || 'local',
  connect = connectProduction,
  expectedCatalog = buildExpectedCatalog,
  prismaStatus = runPrismaStatus,
  timeoutMs = Number(env.SCHEMA_CHECK_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
  log = console.log,
  now = () => new Date(),
} = {}) {
  const report = {
    verdict: 'blocked',
    commit: sha,
    checkedAt: now().toISOString(),
    completed: false,
    blockers: [],
    warnings: [],
    tls: null,
    migrations: { local: 0, applied: null, pending: [], failed: [], divergent: [], checksumDifferences: [] },
    catalog: null,
    prisma: null,
  }
  const cleanups = []
  let secrets = []
  let timer
  // Set when the deadline passes: the abandoned work may still be running and
  // must not touch the report any more.
  let abandoned = false
  const block = (blocker) => {
    if (!abandoned) report.blockers.push(blocker)
  }

  const work = async () => {
    const url = env.PRODUCTION_DATABASE_READONLY_URL?.trim()
    if (!url) {
      block({ code: 'missing_credentials', detail: 'PRODUCTION_DATABASE_READONLY_URL is not set' })
      return
    }
    let target
    try {
      target = connectionTarget(url, env)
    } catch (err) {
      block({ code: 'invalid_credentials', detail: err.message })
      return
    }
    secrets = target.secrets
    maskSecrets(secrets, env, log)
    report.tls = target.local ? 'local (no TLS)' : target.tlsVerified ? 'verified' : 'encrypted, certificate not verified'
    if (!target.local && !target.tlsVerified) {
      report.warnings.push('TLS certificate not verified: set PRODUCTION_DATABASE_CA_CERT to Supabase\'s CA certificate')
    }

    const local = localMigrations(root)
    report.migrations.local = local.length

    let expected
    try {
      log(`[schema-check] building the expected schema from ${local.length} migrations`)
      expected = await expectedCatalog({ root, env, onResource: (fn) => cleanups.push(fn) })
    } catch (err) {
      block({ code: 'expected_schema_unavailable', detail: classifyError(err, secrets).detail })
      return
    }

    let production
    let client
    let ended = false
    const endClient = async () => {
      if (client && !ended) {
        ended = true
        await client.end().catch(() => {})
      }
    }
    cleanups.push(endClient)
    try {
      log('[schema-check] reading production (read-only transaction)')
      client = await connect(target)
      production = await readProduction(client, local)
    } catch (err) {
      block(classifyError(err, secrets))
      return
    } finally {
      // Closed before Prisma's connection opens: one pooler slot at a time.
      await endClient()
    }
    if (abandoned) return

    const history = compareMigrationHistory(local, production.rows)
    const catalogDifferences = compareSchemaCatalog(expected, production.catalog)
    const readable = production.historyPresent && history.rows > 0
    report.migrations = {
      local: local.length,
      applied: readable ? history.applied : null,
      pending: readable ? [...new Set([...history.pending, ...production.compatibility.missingMigrations])].sort() : [],
      failed: history.failed,
      divergent: history.divergent,
      checksumDifferences: history.checksumDifferences,
      schemaVersion: production.compatibility.schemaVersion,
    }
    report.catalog = { expected: catalogSize(expected), differences: catalogDifferences }
    const { role: _role, ...privileges } = production.privileges
    report.role = privileges
    report.warnings.push(...privilegeWarnings(production.privileges))
    if (history.checksumDifferences.length > 0) {
      report.warnings.push(
        `checksum differs from every LF/CRLF form of the file for ${history.checksumDifferences.join(', ')} ` +
          '(usually a migration applied from a checkout with other line endings; the catalog comparison covers its effect)',
      )
    }

    log('[schema-check] asking prisma migrate status for a second opinion')
    const prisma = await prismaStatus({ url, root, env })
    if (abandoned) return
    report.prisma = prisma

    const verdict = evaluateRelease({
      privileges: production.privileges,
      historyPresent: production.historyPresent,
      history,
      compatibility: production.compatibility,
      catalogDifferences,
      prismaExitCode: prisma?.exitCode ?? null,
    })
    if (abandoned) return
    report.blockers.push(...verdict)
    report.completed = true
  }

  // The deadline timer is deliberately NOT unref()'d. While the check waits on a
  // database or container that never answers, this timer can be the only thing
  // keeping the event loop alive; unref()'d, Node would let the loop drain with
  // the check still pending (node:test then cancels it: "Promise resolution is
  // still pending but the event loop has already resolved") instead of
  // reporting the timeout. `finally` clears it, so it never outlives the check,
  // and the CLI exits explicitly after a timeout, whatever work was abandoned.
  try {
    await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new CheckTimeoutError(`the check did not finish within ${Math.round(timeoutMs / 1000)} s`)),
          timeoutMs,
        )
      }),
    ])
  } catch (err) {
    abandoned = true
    report.completed = false
    report.blockers.push(classifyError(err, secrets))
  } finally {
    clearTimeout(timer)
    for (const cleanup of cleanups.splice(0)) {
      try {
        await cleanup()
      } catch {
        // best effort
      }
    }
  }

  if (!report.completed && report.blockers.length === 0) {
    report.blockers.push({ code: 'incomplete', detail: 'the check did not complete' })
  }
  report.verdict = report.completed && report.blockers.length === 0 ? 'compatible' : 'blocked'
  // Nothing secret may leave this function, whatever produced the text.
  for (const b of report.blockers) b.detail = scrub(b.detail, secrets)
  report.warnings = report.warnings.map((w) => scrub(w, secrets))
  return report
}

// ── Output ───────────────────────────────────────────────────────────────────

export function formatReport(report) {
  const lines = [`[schema-check] commit ${report.commit}: ${report.verdict.toUpperCase()}`]
  const m = report.migrations
  if (m.applied !== null) lines.push(`[schema-check] migrations: ${m.local} in this commit, ${m.applied} applied in production`)
  if (m.pending.length) lines.push(`[schema-check] pending migrations (${m.pending.length}):`, ...m.pending.map((n) => `  - ${n}`))
  for (const b of report.blockers) lines.push(`[schema-check] BLOCKED (${b.code}): ${b.detail}`)
  for (const w of report.warnings) lines.push(`[schema-check] warning: ${w}`)
  return lines.join('\n')
}

export function summaryMarkdown(report) {
  const m = report.migrations
  const out = [
    `### Database Compatibility Check: ${report.verdict === 'compatible' ? '✅ compatible' : '⛔ blocked'}`,
    '',
    `Commit \`${report.commit}\` against the production database, ${report.checkedAt}.`,
    '',
    '| | |',
    '|---|---|',
    `| Migrations in this commit | ${m.local} |`,
    `| Applied in production | ${m.applied ?? 'unknown'} |`,
    `| Pending | ${m.pending.length ? m.pending.map((n) => `\`${n}\``).join('<br>') : m.applied === null ? 'unknown' : 'none'} |`,
    `| Failed / unfinished | ${m.failed.length ? m.failed.map((n) => `\`${n}\``).join('<br>') : m.applied === null ? 'unknown' : 'none'} |`,
    `| In production, not in this commit | ${m.divergent.length ? m.divergent.map((n) => `\`${n}\``).join('<br>') : m.applied === null ? 'unknown' : 'none'} |`,
    `| Catalog differences | ${report.catalog ? report.catalog.differences.length : 'unknown'} |`,
    `| prisma migrate status | ${report.prisma ? `exit ${report.prisma.exitCode ?? 'none (did not finish)'}` : 'not run'} |`,
    `| TLS | ${report.tls ?? 'not connected'} |`,
    '',
  ]
  if (report.blockers.length) {
    out.push('**Deployment blocked:**', '', ...report.blockers.map((b) => `- \`${b.code}\`: ${b.detail}`), '')
    out.push(
      'Nothing was deployed and nothing was changed in the database. Apply pending migrations through the ' +
        'approved operator procedure (docs/RELEASE.md), then use **Re-run failed jobs** on the newest run of `main`: ' +
        'the check runs again against the schema as it is then.',
      '',
    )
  }
  if (report.warnings.length) out.push('**Warnings:**', '', ...report.warnings.map((w) => `- ${w}`), '')
  return out.join('\n')
}

function publish(report, env, log) {
  log(formatReport(report))
  if (env.GITHUB_ACTIONS === 'true') {
    for (const b of report.blockers) log(`::error title=Database Compatibility Check::${b.code}: ${b.detail}`)
    for (const w of report.warnings) log(`::warning title=Database Compatibility Check::${w}`)
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summaryMarkdown(report)}\n`)
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `verdict=${report.verdict}\npending=${report.migrations.pending.join(',')}\n`)
  }
}

export async function main({ env = process.env, log = console.log, ...deps } = {}) {
  const report = await runProductionSchemaCheck({ env, log, ...deps })
  publish(report, env, log)
  return { report, exitCode: report.verdict === 'compatible' ? 0 : 1 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { exitCode } = await main()
  // Exit explicitly: a timed-out step may still hold a socket or a child.
  process.exit(exitCode)
}
