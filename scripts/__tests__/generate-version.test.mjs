/**
 * bwsb-only tests for generate-version.mjs: build metadata provided through
 * GIT_COMMIT / APP_VERSION (Docker `--build-arg`s) versus resolved from git.
 *
 * Kept out of versioning.test.mjs, which is shared verbatim with fwsb.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'

import { APPLICATION, generateBuildInfo, readProvidedMetadata, writeBuildInfo } from '../generate-version.mjs'
import { runGit } from '../versioning.mjs'
import { loadBuildInfo } from '../../src/lib/buildInfo.js'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sha = (n) => n.toString(16).padStart(40, '0')
const NOW = new Date('2026-12-14T12:00:00.000Z')
const DOCKER_DEFAULTS = { GIT_COMMIT: 'unknown', APP_VERSION: 'dev' }
/** Never reach a network during tests, whatever CI variables the runner has. */
const OFFLINE = { VERSION_REMOTE_LOOKUP: 'false' }

let root
const saved = {}

before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'bwsb-generate-version-'))
  const emptyConfig = path.join(root, 'empty-gitconfig')
  writeFileSync(emptyConfig, '')
  const isolated = {
    GIT_AUTHOR_NAME: 'Version Test',
    GIT_AUTHOR_EMAIL: 'version-test@example.invalid',
    GIT_COMMITTER_NAME: 'Version Test',
    GIT_COMMITTER_EMAIL: 'version-test@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    // A directory without .git must stay without one, even if the temp dir sits inside a repository.
    GIT_CEILING_DIRECTORIES: root,
  }
  for (const [key, value] of Object.entries(isolated)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
})

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})

/** A build context like the Docker image's: version.json, no .git. */
function contextWithoutGit(name, config = { major: 1, minor: 0 }) {
  const dir = path.join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'version.json'), `${JSON.stringify(config)}\n`)
  return dir
}

// ── validation ───────────────────────────────────────────────────────────────

describe('GIT_COMMIT / APP_VERSION validation', () => {
  it('treats unset, empty and the Dockerfile defaults "unknown"/"dev" as not provided', () => {
    for (const env of [
      {},
      { GIT_COMMIT: '', APP_VERSION: '' },
      { GIT_COMMIT: '   ', APP_VERSION: '  ' },
      DOCKER_DEFAULTS,
      { GIT_COMMIT: ' UNKNOWN ', APP_VERSION: 'Dev' },
      { GIT_COMMIT: 'dev', APP_VERSION: 'unknown' },
    ]) {
      assert.deepEqual(readProvidedMetadata(env), { sha: null, release: null }, JSON.stringify(env))
    }
  })

  it('accepts a full SHA-1 or SHA-256 commit, normalized to lowercase', () => {
    const upper = 'ABCDEF0123'.repeat(4)
    assert.equal(readProvidedMetadata({ GIT_COMMIT: ` ${upper} ` }).sha, upper.toLowerCase())
    assert.equal(readProvidedMetadata({ GIT_COMMIT: 'a'.repeat(64) }).sha, 'a'.repeat(64))
  })

  it('accepts a release version with or without the tag prefix', () => {
    assert.deepEqual(readProvidedMetadata({ APP_VERSION: '1.0.15' }).release, { major: 1, minor: 0, patch: 15 })
    assert.deepEqual(readProvidedMetadata({ APP_VERSION: 'v1.0.15' }).release, { major: 1, minor: 0, patch: 15 })
    assert.deepEqual(readProvidedMetadata({ APP_VERSION: ' 2.10.0 ' }).release, { major: 2, minor: 10, patch: 0 })
  })

  it('rejects a commit that is not a full SHA', () => {
    for (const bad of ['abc1234', 'g'.repeat(40), `${sha(1)}0`, 'HEAD', 'main', `${sha(1)} extra`]) {
      assert.throws(() => readProvidedMetadata({ GIT_COMMIT: bad }), /GIT_COMMIT=.* is not a full commit SHA/, bad)
    }
  })

  it('rejects anything that is not a plain MAJOR.MINOR.PATCH release', () => {
    for (const bad of ['1.0', '1', '1.0.0.0', '01.0.0', '1.0.0-dev+abc1234', '1.0.15-rc.1', 'vv1.0.0', 'V1.0.0', 'latest']) {
      assert.throws(() => readProvidedMetadata({ APP_VERSION: bad }), /APP_VERSION=.* is not a release version/, bad)
    }
  })
})

// ── a build context without .git, like `docker build` ────────────────────────

describe('in a build context without .git (Docker)', () => {
  it('uses GIT_COMMIT and APP_VERSION, with the same build-info.json fields as always', () => {
    const cwd = contextWithoutGit('docker-both')
    const metadata = generateBuildInfo({ cwd, env: { GIT_COMMIT: sha(0xabc1234), APP_VERSION: '1.0.15' }, now: NOW })
    assert.deepEqual(metadata, {
      application: APPLICATION,
      version: '1.0.15',
      commit: sha(0xabc1234).slice(0, 7),
      commitSha: sha(0xabc1234),
      buildDate: '2026-12-14T12:00:00Z',
      tag: 'v1.0.15',
      source: 'environment',
    })
  })

  it('builds a development version, without failing, when only the Dockerfile defaults are set', () => {
    const cwd = contextWithoutGit('docker-defaults')
    const metadata = generateBuildInfo({ cwd, env: { ...DOCKER_DEFAULTS, ...OFFLINE }, now: NOW })
    assert.deepEqual(
      [metadata.version, metadata.commit, metadata.commitSha, metadata.tag, metadata.source],
      ['1.0.0-dev', 'unknown', null, null, 'development'],
    )
  })

  it('GIT_COMMIT alone names the commit; without tags its version is a development one', () => {
    const cwd = contextWithoutGit('docker-commit-only')
    const metadata = generateBuildInfo({ cwd, env: { GIT_COMMIT: sha(0xbeef), APP_VERSION: 'dev', ...OFFLINE } })
    assert.deepEqual(
      [metadata.version, metadata.commitSha, metadata.source],
      [`1.0.0-dev+${sha(0xbeef).slice(0, 7)}`, sha(0xbeef), 'development'],
    )
  })

  it('refuses APP_VERSION when no commit can be identified', () => {
    const cwd = contextWithoutGit('docker-version-only')
    assert.throws(
      () => generateBuildInfo({ cwd, env: { GIT_COMMIT: 'unknown', APP_VERSION: '1.0.15', ...OFFLINE } }),
      /without a commit/,
    )
  })

  it('pairs APP_VERSION with the platform commit variable when GIT_COMMIT is absent', () => {
    const cwd = contextWithoutGit('render-version-only')
    const metadata = generateBuildInfo({ cwd, env: { APP_VERSION: '1.0.4', RENDER_GIT_COMMIT: sha(0xcafe) } })
    assert.deepEqual([metadata.version, metadata.commitSha, metadata.source], ['1.0.4', sha(0xcafe), 'environment'])
  })

  it('refuses an APP_VERSION outside the major.minor series of version.json', () => {
    const cwd = contextWithoutGit('docker-wrong-series', { major: 1, minor: 2 })
    assert.throws(
      () => generateBuildInfo({ cwd, env: { GIT_COMMIT: sha(1), APP_VERSION: '1.3.0' } }),
      /outside the 1\.2 series/,
    )
  })

  it('still enforces EXPECTED_APP_VERSION on provided metadata', () => {
    const cwd = contextWithoutGit('docker-expected')
    const env = { GIT_COMMIT: sha(2), APP_VERSION: '1.0.7' }
    assert.equal(generateBuildInfo({ cwd, env: { ...env, EXPECTED_APP_VERSION: '1.0.7' } }).version, '1.0.7')
    assert.throws(
      () => generateBuildInfo({ cwd, env: { ...env, EXPECTED_APP_VERSION: '1.0.8' } }),
      /CI assigned 1\.0\.8/,
    )
  })

  it('writes a build-info.json that GET /version serves as-is', () => {
    const cwd = contextWithoutGit('docker-served')
    const file = path.join(cwd, 'dist', 'build-info.json')
    writeBuildInfo(generateBuildInfo({ cwd, env: { GIT_COMMIT: sha(0xd0c), APP_VERSION: 'v1.0.21' }, now: NOW }), file)
    assert.deepEqual(loadBuildInfo({ buildInfoFile: file, versionFile: path.join(cwd, 'version.json') }), {
      application: APPLICATION,
      version: '1.0.21',
      commit: sha(0xd0c).slice(0, 7),
      buildDate: '2026-12-14T12:00:00Z',
    })
  })
})

// ── a git checkout: local development, GitHub Actions, Render ────────────────

describe('in a git checkout', () => {
  let repo
  let tagged
  let head

  const git = (...args) => {
    const result = runGit(args, { cwd: repo })
    if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
    return result.stdout
  }

  before(() => {
    repo = contextWithoutGit('repo')
    git('init', '--quiet', '-b', 'main')
    git('add', '.')
    git('commit', '--quiet', '-m', 'released')
    tagged = git('rev-parse', 'HEAD')
    git('tag', '-a', 'v1.0.0', '-m', 'bwsb v1.0.0')
    writeFileSync(path.join(repo, 'change.txt'), 'unreleased work')
    git('add', '.')
    git('commit', '--quiet', '-m', 'unreleased')
    head = git('rev-parse', 'HEAD')
  })

  it('without provided metadata resolves from git exactly as before', () => {
    const fromGit = generateBuildInfo({ cwd: repo, env: OFFLINE, now: NOW })
    assert.deepEqual(
      [fromGit.version, fromGit.commitSha, fromGit.source],
      [`1.0.0-dev+${head.slice(0, 7)}`, head, 'development'],
    )
    // The Docker placeholders are no metadata at all: same answer.
    assert.deepEqual(generateBuildInfo({ cwd: repo, env: { ...DOCKER_DEFAULTS, ...OFFLINE }, now: NOW }), fromGit)
  })

  it('reads the version from the commit tag when the tagged commit is checked out', () => {
    git('checkout', '--quiet', '--detach', tagged)
    try {
      const metadata = generateBuildInfo({ cwd: repo, env: { ...DOCKER_DEFAULTS, ...OFFLINE } })
      assert.deepEqual([metadata.version, metadata.tag, metadata.source], ['1.0.0', 'v1.0.0', 'local-tag'])
    } finally {
      git('checkout', '--quiet', 'main')
    }
  })

  it('GIT_COMMIT takes precedence over HEAD and its own tag is still found', () => {
    const metadata = generateBuildInfo({ cwd: repo, env: { GIT_COMMIT: tagged, ...OFFLINE } })
    assert.deepEqual(
      [metadata.version, metadata.commitSha, metadata.tag, metadata.source],
      ['1.0.0', tagged, 'v1.0.0', 'local-tag'],
    )
  })

  it('valid GIT_COMMIT + APP_VERSION take precedence over git', () => {
    const metadata = generateBuildInfo({ cwd: repo, env: { GIT_COMMIT: sha(7), APP_VERSION: '1.0.9', ...OFFLINE } })
    assert.deepEqual([metadata.version, metadata.commitSha, metadata.source], ['1.0.9', sha(7), 'environment'])
  })

  it('APP_VERSION without GIT_COMMIT is paired with the checked-out commit', () => {
    const metadata = generateBuildInfo({ cwd: repo, env: { GIT_COMMIT: 'unknown', APP_VERSION: '1.0.3' } })
    assert.deepEqual([metadata.version, metadata.commitSha, metadata.source], ['1.0.3', head, 'environment'])
  })
})

// ── the real script, run the way `RUN npm run build` runs it in the image ────

describe('the build step inside a Docker image', () => {
  let image

  before(() => {
    // COPY . /app with .git excluded by .dockerignore: the scripts and version.json, nothing else.
    image = contextWithoutGit('image')
    mkdirSync(path.join(image, 'scripts'))
    for (const name of ['generate-version.mjs', 'versioning.mjs']) {
      copyFileSync(path.join(SCRIPTS, name), path.join(image, 'scripts', name))
    }
  })

  const build = (args, out) => {
    const env = { ...process.env, ...OFFLINE, ...args }
    // Not inside an image (and GitHub Actions always sets GITHUB_SHA).
    for (const key of ['EXPECTED_APP_VERSION', 'RENDER_GIT_COMMIT', 'VERCEL_GIT_COMMIT_SHA', 'GITHUB_SHA']) delete env[key]
    return spawnSync(process.execPath, [path.join(image, 'scripts', 'generate-version.mjs'), '--out', out], {
      cwd: image,
      encoding: 'utf8',
      env,
    })
  }

  it('writes the provided commit and version', () => {
    const out = path.join(image, 'dist', 'provided.json')
    const run = build({ GIT_COMMIT: sha(0xf00d), APP_VERSION: '1.0.15' }, out)
    assert.equal(run.status, 0, run.stderr)
    const written = JSON.parse(readFileSync(out, 'utf8'))
    assert.deepEqual(
      [written.version, written.commit, written.commitSha, written.tag, written.source],
      ['1.0.15', sha(0xf00d).slice(0, 7), sha(0xf00d), 'v1.0.15', 'environment'],
    )
  })

  it('builds a development version with the Dockerfile defaults', () => {
    const out = path.join(image, 'dist', 'defaults.json')
    const run = build(DOCKER_DEFAULTS, out)
    assert.equal(run.status, 0, run.stderr)
    const written = JSON.parse(readFileSync(out, 'utf8'))
    assert.deepEqual([written.version, written.commit, written.source], ['1.0.0-dev', 'unknown', 'development'])
  })

  it('fails the build, writing nothing, on a malformed value', () => {
    const out = path.join(image, 'dist', 'malformed.json')
    const run = build({ GIT_COMMIT: 'abc1234', APP_VERSION: '1.0.15' }, out)
    assert.equal(run.status, 1)
    assert.match(run.stderr, /GIT_COMMIT="abc1234" is not a full commit SHA/)
    assert.equal(existsSync(out), false)
  })
})
