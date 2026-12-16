/**
 * The release configuration lives in four files that must agree with each other
 * (docs/RELEASE.md, "One configuration, three places"): Dockerfile, compose.yaml,
 * render.yaml and .github/workflows/ci.yml, plus package.json's start scripts.
 * These tests read them as text — no Docker, no network — and fail when one of
 * them drifts.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (name) => readFileSync(path.join(ROOT, name), 'utf8').replace(/\r\n/g, '\n')

const pkg = JSON.parse(read('package.json'))
const compose = read('compose.yaml')
const render = read('render.yaml')
const ci = read('.github/workflows/ci.yml')

/** Dockerfile instructions: continuation lines joined, comments and blanks dropped. */
const instructions = read('Dockerfile')
  .replace(/\\\n/g, ' ')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))

/** Instructions grouped by build stage, in order. */
const stages = []
for (const line of instructions) {
  const from = line.match(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i)
  if (from) stages.push({ from: from[1], name: from[2] ?? null, lines: [] })
  else stages.at(-1)?.lines.push(line)
}
const stage = (name) => stages.find((s) => s.name === name)
const runtime = stages.at(-1)

/** `node dist/server.js` from `CMD ["node", "dist/server.js"]` (exec form only). */
function execForm(line, keyword) {
  const json = line.slice(keyword.length).trim()
  assert.ok(json.startsWith('['), `${keyword} must use the exec form: ${line}`)
  return JSON.parse(json)
}

/** One service block of compose.yaml (two-space indented key under `services:`). */
function composeService(name) {
  const body = compose.split(/^services:\n/m)[1] ?? ''
  const match = body.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|^\\S|(?![\\s\\S]))`, 'm'))
  assert.ok(match, `compose.yaml has no service ${name}`)
  return match[1]
}
const composeCommand = (name) => JSON.parse(composeService(name).match(/^    command: (\[.*\])$/m)[1])

/** One `- type:` entry of render.yaml, by service name. */
function renderService(name) {
  const block = render.split(/^  - type: /m).find((b) => new RegExp(`^    name: ${name}$`, 'm').test(b))
  assert.ok(block, `render.yaml has no service ${name}`)
  return block
}
const renderValue = (block, key) => block.match(new RegExp(`^    ${key}: (.+)$`, 'm'))?.[1].trim()
const renderEnv = (block, key) =>
  block.match(new RegExp(`- key: ${key}\\n\\s+value: "?([^"\\n]+)"?`))?.[1]

/** `npm run <script>` / `npm start` → the command it finally runs. */
function resolveNpm(command) {
  const run = command.match(/^npm (?:run )?(\S+)$/)
  return run ? resolveNpm(pkg.scripts[run[1]]) : command
}

describe('Dockerfile', () => {
  it('builds and runs on one shared base stage, so Prisma generates the engine for the runtime OS', () => {
    const base = stages[0]
    assert.match(base.from, /^node:\d+-[a-z]+-slim$/, 'base pins the Node major and the Debian release')
    assert.equal(stage('builder')?.from, base.name)
    assert.equal(runtime.from, base.name)
    assert.equal(runtime.name, 'runtime', 'the runtime is the last stage (what a plain `docker build` produces)')
  })

  it('runs as the unprivileged node user with an exec-form CMD starting the API', () => {
    assert.ok(runtime.lines.includes('USER node'))
    const cmd = runtime.lines.find((l) => l.startsWith('CMD '))
    assert.deepEqual(execForm(cmd, 'CMD'), ['node', 'dist/server.js'])
  })

  it('health-checks GET /health (liveness, no database) on the port the image sets', () => {
    const healthcheck = runtime.lines.find((l) => l.startsWith('HEALTHCHECK '))
    assert.ok(healthcheck, 'runtime has a HEALTHCHECK')
    assert.match(healthcheck, /CMD \["node", "-e", ".*\/health'/)
    assert.doesNotMatch(healthcheck, /\/health\/ready/)
    assert.ok(runtime.lines.includes('ENV PORT=3000'))
    assert.ok(runtime.lines.includes('EXPOSE 3000'))
  })

  it('declares GIT_COMMIT and APP_VERSION in the builder before `npm run build`', () => {
    const lines = stage('builder').lines
    const build = lines.indexOf('RUN npm run build')
    assert.ok(build > 0)
    for (const arg of ['ARG GIT_COMMIT=unknown', 'ARG APP_VERSION=dev']) {
      const at = lines.indexOf(arg)
      assert.ok(at >= 0 && at < build, `${arg} precedes the build`)
    }
  })

  it('ships runtime packages only and no package manager', () => {
    const prune = stage('builder').lines.find((l) => l.includes('npm prune'))
    assert.match(prune, /--omit=dev/)
    assert.match(prune, /npm ls --omit=dev --all/, 'the pruned tree is verified')
    assert.ok(runtime.lines.some((l) => l.startsWith('RUN rm -rf /usr/local/lib/node_modules/npm')))
    assert.ok(!runtime.lines.some((l) => /^COPY (?!--from=builder)/.test(l)), 'runtime copies from the builder only')
  })

  it('passes no secret through ARG or ENV', () => {
    for (const line of instructions.filter((l) => /^(ARG|ENV) /.test(l))) {
      assert.doesNotMatch(line, /SECRET|PASSWORD|TOKEN|_KEY|DATABASE_URL|SUPABASE/i, line)
    }
  })
})

describe('.dockerignore', () => {
  it('keeps env files, git metadata and local builds out of the build context', () => {
    const entries = read('.dockerignore').split('\n').map((l) => l.trim())
    for (const entry of ['.env*', '.git', 'node_modules', 'dist']) assert.ok(entries.includes(entry), entry)
  })
})

describe('Render, Docker and CI agree', () => {
  const api = renderService('bwsb-api')
  const worker = renderService('bwsb-worker')

  it('start the API with the same command', () => {
    assert.equal(resolveNpm(renderValue(api, 'startCommand')), 'node dist/server.js')
    assert.deepEqual(composeCommand('api'), ['node', 'dist/server.js'])
  })

  it('start the jobs worker with the same command, and the Reddit worker with its npm script', () => {
    assert.equal(resolveNpm(renderValue(worker, 'startCommand')), 'node dist/worker.js')
    assert.deepEqual(composeCommand('jobs-worker'), resolveNpm('npm run start:worker:jobs').split(' '))
    assert.deepEqual(composeCommand('reddit-worker'), resolveNpm('npm run start:worker:reddit').split(' '))
  })

  it('use /health as the API health check', () => {
    assert.equal(renderValue(api, 'healthCheckPath'), '/health')
    assert.match(composeService('api'), /fetch\('http:\/\/127\.0\.0\.1:3000\/health'/)
  })

  it('give every process the same SERVICE_ROLE', () => {
    assert.equal(renderEnv(api, 'SERVICE_ROLE'), 'api')
    assert.equal(renderEnv(worker, 'SERVICE_ROLE'), 'worker')
    assert.match(composeService('api'), /^      SERVICE_ROLE: api$/m)
    for (const name of ['jobs-worker', 'reddit-worker']) {
      assert.match(composeService(name), /^      SERVICE_ROLE: worker$/m, name)
    }
  })

  it('build with the same Node major', () => {
    const major = read('.node-version').trim().split('.')[0]
    assert.equal(stages[0].from.match(/^node:(\d+)/)[1], major, 'Dockerfile')
    const ciVersions = [...ci.matchAll(/node-version: (\S+)/g)].map((m) => m[1])
    assert.ok(ciVersions.length > 0)
    for (const version of ciVersions) assert.equal(version, major, 'ci.yml')
  })
})

describe('compose.yaml', () => {
  it('starts only the API by default; workers are opt-in and skip the image health check', () => {
    assert.doesNotMatch(composeService('api'), /profiles:/)
    for (const name of ['jobs-worker', 'reddit-worker']) {
      const service = composeService(name)
      assert.match(service, /^    profiles: \["workers"\]$/m, name)
      assert.match(service, /^    healthcheck:\n      disable: true$/m, name)
    }
  })

  it('publishes the API on loopback only and hardcodes no production endpoint', () => {
    assert.match(composeService('api'), /- "127\.0\.0\.1:8081:3000"/)
    assert.doesNotMatch(compose, /onrender\.com|vercel\.app|supabase\.co|https:\/\//)
  })
})
