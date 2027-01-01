/**
 * The production deploy path in .github/workflows/ci.yml, read as text: the
 * Render hooks are reachable only through the Database Compatibility Check,
 * and nothing in the production jobs can change a database schema
 * (docs/RELEASE.md, "Database Compatibility Check").
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkerRoleSql } from '../../src/lib/productionSchemaCheck.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8').replace(/\r\n/g, '\n')
const ci = read('.github/workflows/ci.yml')
/** ci.yml without YAML comments: what GitHub actually executes. */
const ciCode = ci.replace(/^\s*#.*$/gm, '')

/** `jobs:` entries (two-space keys), each with its raw text. */
const jobs = Object.fromEntries(
  ci
    .split(/^jobs:\n/m)[1]
    .split(/^(?= {2}[a-z][\w-]*:\n)/m)
    .map((block) => [block.match(/^ {2}([a-z][\w-]*):/)?.[1], block])
    .filter(([name]) => name),
)
const job = (name) => {
  assert.ok(jobs[name], `ci.yml has no job ${name}`)
  return jobs[name]
}
const needsOf = (name) => [...(job(name).match(/^ {4}needs:\n((?: {6}- .+\n)+)/m)?.[1] ?? '').matchAll(/- (\S+)/g)].map((m) => m[1])
const ifOf = (name) => job(name).match(/^ {4}if: (.+)$/m)?.[1]
/** Every `run:` command of a job (single line or block). */
const runsOf = (name) =>
  [...job(name).matchAll(/^ {8}run: (\|\n((?: {10}.*\n?)+)|.+)$/gm)].map((m) => (m[2] ?? m[1]).replace(/^ {10}/gm, '').trim())
const withoutComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const MIGRATING = /prisma\s+migrate\s+(deploy|dev|reset|resolve)|prisma\s+db\s+push|db:setup|db:reset|prisma:migrate|migrate:deploy|setup-test-db|\bDROP\b|\bALTER\b/i

describe('ci.yml: the Database Compatibility Check gates every production deploy', () => {
  it('the check runs after every other check, on main', () => {
    assert.match(job('schema'), /^ {4}name: Database Compatibility Check$/m)
    assert.deepEqual(needsOf('schema').sort(), ['build', 'integration', 'lint', 'test', 'typecheck'])
    assert.equal(ifOf('schema'), "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')")
  })

  it('Deploy Production needs every check, the Database Compatibility Check included, and deploys on pushes to main only', () => {
    assert.deepEqual(needsOf('deploy').sort(), ['build', 'integration', 'lint', 'schema', 'test', 'typecheck', 'version'])
    assert.equal(ifOf('deploy'), "github.event_name == 'push' && github.ref == 'refs/heads/main'")
  })

  it('no job can run past a failed dependency or hide a failure', () => {
    assert.doesNotMatch(ciCode, /continue-on-error/)
    assert.doesNotMatch(ciCode, /\b(always|failure|cancelled)\(\)/)
    for (const name of Object.keys(jobs)) assert.doesNotMatch(ifOf(name) ?? '', /success\(\)|\|\|\s*true/, name)
  })

  it('the Render hooks are used by one step of Deploy Production only, which rechecks before calling them', () => {
    for (const [name, text] of Object.entries(jobs)) {
      if (name !== 'deploy') assert.doesNotMatch(text, /DEPLOY_HOOK_URL/, name)
    }
    const deploy = job('deploy')
    assert.equal((deploy.match(/secrets\.RENDER_API_DEPLOY_HOOK_URL/g) ?? []).length, 1)
    assert.equal((deploy.match(/secrets\.RENDER_WORKER_DEPLOY_HOOK_URL/g) ?? []).length, 1)
    assert.doesNotMatch(deploy, /curl|wget/)
    assert.deepEqual(runsOf('deploy'), ['npm ci', 'node --import tsx scripts/deploy-production.mjs'])
    assert.ok(deploy.trimEnd().endsWith('run: node --import tsx scripts/deploy-production.mjs'), 'the hook step is the last step')
    const script = withoutComments(read('scripts/deploy-production.mjs'))
    assert.ok(script.indexOf('await check(') > 0, 'the recheck')
    assert.ok(script.indexOf('await check(') < script.indexOf('await callHook('), 'the recheck precedes the hooks')
    assert.ok(script.indexOf('await currentHead()') < script.indexOf('await callHook('), 'so does the head check')
  })

  it('no other workflow can call a deploy hook', () => {
    for (const file of readdirSync(path.join(ROOT, '.github', 'workflows'))) {
      if (file === 'ci.yml') continue
      assert.doesNotMatch(read(`.github/workflows/${file}`), /DEPLOY_HOOK|api\.render\.com\/deploy/, file)
    }
  })

  it('one production run at a time, never cancelled half-way', () => {
    assert.match(job('deploy'), /concurrency:\n {6}group: production-deployment\n {6}cancel-in-progress: false/)
  })

  it('the read-only credential reaches only the two steps that use it, never a job-wide env or npm ci', () => {
    for (const [name, text] of Object.entries(jobs)) {
      if (name !== 'schema' && name !== 'deploy') assert.doesNotMatch(text, /PRODUCTION_DATABASE/, name)
    }
    for (const name of ['schema', 'deploy']) {
      assert.doesNotMatch(job(name), /^ {4}env:/m, `${name}: no job-level env`)
      assert.equal((job(name).match(/secrets\.PRODUCTION_DATABASE_READONLY_URL/g) ?? []).length, 1, name)
    }
    assert.deepEqual(runsOf('schema'), ['npm ci', 'node --import tsx scripts/check-production-schema.mjs'])
    assert.doesNotMatch(ci, /DATABASE_URL: \$\{\{ secrets\.PRODUCTION/, 'production never becomes DATABASE_URL')
  })

  it('nothing in the production jobs, or the scripts they run, can change a schema', () => {
    for (const name of ['schema', 'deploy']) for (const run of runsOf(name)) assert.doesNotMatch(run, MIGRATING, run)
    for (const file of ['scripts/check-production-schema.mjs', 'scripts/deploy-production.mjs', 'src/lib/productionSchemaCheck.ts']) {
      const source = withoutComments(read(file))
      assert.doesNotMatch(source, /['"]migrate['"],\s*['"](deploy|dev|reset|resolve)['"]|['"]db['"],\s*['"]push['"]/, file)
    }
    const check = withoutComments(read('scripts/check-production-schema.mjs'))
    assert.match(check, /\[PRISMA_CLI, 'migrate', 'status'\]/, 'Prisma is asked for status, nothing else')
    assert.equal((check.match(/\bspawn\(/g) ?? []).length, 1)
    // Production statements: transaction control, SET LOCAL and SELECTs only.
    const sql = [...check.matchAll(/client\.query\(\s*[`'"]([^`'"]+)/g)].map((m) => m[1])
    assert.ok(sql.length >= 5)
    for (const statement of sql) assert.match(statement, /^(BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY|ROLLBACK|SET LOCAL )/, statement)
  })

  it('the only database CI migrates is the TEST project, in Integration Tests', () => {
    for (const [name] of Object.entries(jobs)) {
      if (name === 'integration') continue
      for (const run of runsOf(name)) assert.doesNotMatch(run, MIGRATING, `${name}: ${run}`)
    }
    assert.match(job('integration'), /TEST_DATABASE_URL: \$\{\{ secrets\.TEST_DATABASE_URL \}\}/)
  })
})

describe('docs/RELEASE.md', () => {
  it('documents exactly the role SQL the integration test runs', () => {
    const doc = read('docs/RELEASE.md')
    assert.ok(doc.includes(checkerRoleSql('yolopulse_schema_checker', 'REPLACE_WITH_GENERATED_PASSWORD')))
  })

  it('names every secret the workflow reads for the check', () => {
    const doc = read('docs/RELEASE.md')
    for (const secret of new Set([...ci.matchAll(/secrets\.(PRODUCTION_\w+)/g)].map((m) => m[1]))) assert.match(doc, new RegExp(secret))
  })
})
