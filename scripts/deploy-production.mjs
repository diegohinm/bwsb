#!/usr/bin/env node
/**
 * DEPLOY PRODUCTION — the last step of CI on main (.github/workflows/ci.yml,
 * "Deploy Production"), and the only code that calls the Render deploy hooks.
 *
 *   node --import tsx scripts/deploy-production.mjs
 *
 * The job only starts when every other job succeeded, the Database
 * Compatibility Check included. This script then, in order, and stopping at
 * the first failure without calling any hook:
 *
 *   1. requires both hook URLs and the commit (GITHUB_SHA);
 *   2. RECHECKS the production schema against this commit
 *      (scripts/check-production-schema.mjs) — minutes can pass between the
 *      check job and this one (the queue of the production-deployment group),
 *      and only a verdict reached here, right before the hooks, counts;
 *   3. confirms the commit is still the head of main: a run overtaken by a
 *      newer push deploys nothing (exit 0), and the newer run decides;
 *   4. calls the API hook, then — only if Render accepted it — the worker hook,
 *      both with ref=<this commit>.
 *
 * Hook URLs carry Render's key: never printed (masked, and only the HTTP
 * status is logged).
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { formatReport, runProductionSchemaCheck, summaryMarkdown } from './check-production-schema.mjs'

/** The commit main points at on GitHub now, or throws. */
export function mainHead({ cwd = process.cwd() } = {}) {
  const result = spawnSync('git', ['ls-remote', '--exit-code', 'origin', 'refs/heads/main'], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (result.status !== 0) throw new Error(`git ls-remote failed (exit ${result.status ?? 'none'})`)
  const sha = result.stdout.trim().split(/\s+/)[0]
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('git ls-remote returned no commit for main')
  return sha
}

/** The hook URL with ref=<sha>, whatever query string it already has. */
export function hookUrl(base, sha) {
  const url = new URL(base)
  url.searchParams.set('ref', sha)
  return url.toString()
}

async function callHook(name, base, sha, fetchImpl, log) {
  let response
  try {
    response = await fetchImpl(hookUrl(base, sha), { method: 'GET', signal: AbortSignal.timeout(30_000) })
  } catch (err) {
    // The cause stays attached for debugging; only this message is printed (it has no URL).
    throw new Error(`${name} deploy hook could not be reached (${err?.name ?? 'error'})`, { cause: err })
  }
  log(`[deploy] ${name} deploy hook: HTTP ${response.status}`)
  if (!response.ok) throw new Error(`${name} deploy hook answered HTTP ${response.status}`)
}

/**
 * Returns { outcome, exitCode, hooks } where outcome is one of
 * deployed | superseded | blocked | failed. Never calls a hook unless the
 * recheck said "compatible" and the commit is main's head.
 */
export async function deployProduction({
  env = process.env,
  check = runProductionSchemaCheck,
  currentHead = mainHead,
  fetchImpl = globalThis.fetch,
  log = console.log,
} = {}) {
  const sha = env.GITHUB_SHA
  const hooks = []
  const api = env.RENDER_API_DEPLOY_HOOK_URL?.trim()
  const worker = env.RENDER_WORKER_DEPLOY_HOOK_URL?.trim()
  if (env.GITHUB_ACTIONS === 'true') {
    for (const url of [api, worker]) if (url) log(`::add-mask::${url}`)
  }
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
    return { outcome: 'failed', exitCode: 1, hooks, reason: 'GITHUB_SHA is not a commit id' }
  }
  const missing = [['RENDER_API_DEPLOY_HOOK_URL', api], ['RENDER_WORKER_DEPLOY_HOOK_URL', worker]]
    .filter(([, value]) => !value)
    .map(([name]) => name)
  if (missing.length) return { outcome: 'failed', exitCode: 1, hooks, reason: `missing secrets: ${missing.join(', ')}` }
  for (const [name, value] of [['RENDER_API_DEPLOY_HOOK_URL', api], ['RENDER_WORKER_DEPLOY_HOOK_URL', worker]]) {
    try {
      new URL(value)
    } catch {
      return { outcome: 'failed', exitCode: 1, hooks, reason: `${name} is not a URL` }
    }
  }

  let report
  try {
    report = await check({ env, sha, log })
  } catch {
    report = null
  }
  if (!report || report.verdict !== 'compatible') {
    return { outcome: 'blocked', exitCode: 1, hooks, report, reason: 'the database compatibility recheck did not pass' }
  }

  let head
  try {
    head = await currentHead()
  } catch (err) {
    return { outcome: 'failed', exitCode: 1, hooks, report, reason: `could not read main's head: ${err.message}` }
  }
  if (head !== sha) {
    return { outcome: 'superseded', exitCode: 0, hooks, report, head, reason: `main is now ${head.slice(0, 7)}` }
  }

  for (const [name, base] of [['API', api], ['Worker', worker]]) {
    try {
      hooks.push(name)
      await callHook(name, base, sha, fetchImpl, log)
    } catch (err) {
      return { outcome: 'failed', exitCode: 1, hooks, report, reason: err.message }
    }
  }
  return { outcome: 'deployed', exitCode: 0, hooks, report }
}

function summary(result, env) {
  const sha = env.GITHUB_SHA ?? ''
  const version = env.VERSION ? ` \`v${env.VERSION}\`` : ''
  const head = {
    deployed: `### Render deploy triggered: bwsb${version}`,
    superseded: `### Not deployed: bwsb${version} was overtaken by a newer commit`,
    blocked: `### Not deployed: bwsb${version} — the database recheck blocked it`,
    failed: `### Deploy failed: bwsb${version}`,
  }[result.outcome]
  const lines = [head, '']
  if (result.outcome === 'deployed') {
    lines.push(
      `API and Worker deploy hooks were called with \`ref=${sha}\`. Render builds asynchronously; once it finishes, ` +
        `\`GET /version\` should report${env.VERSION ? ` \`${env.VERSION}\` and` : ''} commit \`${sha.slice(0, 7)}\`.`,
    )
  } else {
    lines.push(`${result.reason}. Hooks called: ${result.hooks.length ? result.hooks.join(', ') : 'none'}.`)
  }
  if (result.report) lines.push('', summaryMarkdown(result.report))
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await deployProduction()
  if (result.report) console.log(formatReport(result.report))
  console.log(`[deploy] ${result.outcome}${result.reason ? `: ${result.reason}` : ''}`)
  if (result.exitCode !== 0) console.log(`::error title=Deploy Production::${result.outcome}: ${result.reason}`)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary(result, process.env)}\n`)
  process.exit(result.exitCode)
}
