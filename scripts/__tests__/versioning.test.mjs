/**
 * Tests for the versioning scripts. Plain node:test so the same file runs in
 * bwsb (`npm test`, through tsx) and fwsb (`npm run test:scripts`).
 *
 * The last block drives REAL git repositories — a bare "GitHub" remote plus
 * clones in a temp directory — through the same entry points CI and the build
 * use, so tag pushing, reuse and races are exercised against git itself.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, before, describe, it } from 'node:test'

import {
  assignVersion,
  buildMetadata,
  createRemoteTag,
  developmentVersion,
  findVersionForCommit,
  isoTimestamp,
  listRemoteTags,
  nextPatch,
  parseTagRefs,
  parseVersionConfig,
  parseVersionTag,
  repositorySlug,
  runGit,
  seriesWarnings,
  shouldLookupRemote,
} from '../versioning.mjs'
import { APPLICATION, generateBuildInfo, writeBuildInfo } from '../generate-version.mjs'

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sha = (n) => n.toString(16).padStart(40, '0')
const tag = (name, commit) => ({ name, sha: commit })

// ── version.json ─────────────────────────────────────────────────────────────

describe('version.json', () => {
  it('accepts { major, minor }, including a BOM written by a Windows editor', () => {
    assert.deepEqual(parseVersionConfig('{"major":1,"minor":0}'), { major: 1, minor: 0 })
    assert.deepEqual(parseVersionConfig(String.fromCharCode(0xfeff) + '{ "major": 2, "minor": 7 }'), { major: 2, minor: 7 })
  })

  it('rejects a hand-written patch: it is assigned by CI', () => {
    assert.throws(() => parseVersionConfig('{"major":1,"minor":0,"patch":3}'), /must not contain "patch"/)
  })

  it('rejects anything that is not a non-negative integer pair', () => {
    for (const bad of [
      '{"major":-1,"minor":0}',
      '{"major":1.5,"minor":0}',
      '{"major":"1","minor":0}',
      '{"major":1}',
      '[1,0]',
      'not json',
    ]) {
      assert.throws(() => parseVersionConfig(bad), Error, bad)
    }
  })
})

// ── tags and patch arithmetic ────────────────────────────────────────────────

describe('patch numbering', () => {
  it('parses only plain vMAJOR.MINOR.PATCH tags', () => {
    assert.deepEqual(parseVersionTag('v1.2.3'), { major: 1, minor: 2, patch: 3 })
    for (const other of ['v1.2', 'v1.2.3-rc.1', '1.2.3', 'v01.2.3', 'release-1', 'v1.2.3^{}']) {
      assert.equal(parseVersionTag(other), null, other)
    }
  })

  it('starts a series at 0 and continues from the HIGHEST patch, not the tag count', () => {
    const config = { major: 1, minor: 0 }
    assert.equal(nextPatch([], config), 0)
    assert.equal(nextPatch([tag('v1.0.0', sha(1)), tag('v1.0.1', sha(2))], config), 2)
    assert.equal(nextPatch([tag('v1.0.0', sha(1)), tag('v1.0.5', sha(2))], config), 6)
  })

  it('restarts at 0 when major or minor changes, ignoring other series and foreign tags', () => {
    const tags = [tag('v1.0.0', sha(1)), tag('v1.0.9', sha(2)), tag('v1.0.10-beta', sha(3)), tag('nightly', sha(4))]
    assert.equal(nextPatch(tags, { major: 1, minor: 0 }), 10)
    assert.equal(nextPatch(tags, { major: 1, minor: 1 }), 0)
    assert.equal(nextPatch(tags, { major: 2, minor: 0 }), 0)
    assert.equal(nextPatch([...tags, tag('v1.1.0', sha(5))], { major: 1, minor: 1 }), 1)
  })

  it('finds the version a commit already has, within its own series only', () => {
    const tags = [tag('v1.0.0', sha(1)), tag('v1.0.1', sha(2)), tag('v0.9.4', sha(2))]
    assert.equal(findVersionForCommit(tags, sha(2), { major: 1, minor: 0 })?.version, '1.0.1')
    assert.equal(findVersionForCommit(tags, sha(2), { major: 0, minor: 9 })?.version, '0.9.4')
    assert.equal(findVersionForCommit(tags, sha(3), { major: 1, minor: 0 }), null)
    assert.equal(findVersionForCommit(tags, sha(2).toUpperCase(), { major: 1, minor: 0 })?.version, '1.0.1')
  })

  it('reads annotated tags by the commit they point at (the peeled ^{} line)', () => {
    const output = [
      `${'a'.repeat(40)}\trefs/tags/v1.0.0`,
      `${sha(1)}\trefs/tags/v1.0.0^{}`,
      `${sha(2)}\trefs/tags/v1.0.1`,
      'garbage line',
    ].join('\n')
    assert.deepEqual(parseTagRefs(output), [tag('v1.0.0', sha(1)), tag('v1.0.1', sha(2))])
  })

  it('warns about a lowered major/minor and about tags of another series on the commit', () => {
    const warnings = seriesWarnings([tag('v1.3.0', sha(1)), tag('v0.1.0', sha(9))], sha(9), { major: 1, minor: 2 })
    assert.equal(warnings.length, 2)
    assert.match(warnings.join('\n'), /v0\.1\.0/)
    assert.match(warnings.join('\n'), /newer series exist \(v1\.3\.\*\)/)
    assert.deepEqual(seriesWarnings([tag('v1.2.0', sha(1))], sha(1), { major: 1, minor: 2 }), [])
  })
})

// ── assignVersion against a simulated remote ─────────────────────────────────

/** An in-memory remote whose tag creation is atomic, like a real git push. */
function fakeRemote(initial = []) {
  const tags = new Map(initial.map((t) => [t.name, t.sha]))
  return {
    tags,
    created: [],
    list() {
      return [...tags].map(([name, commit]) => ({ name, sha: commit }))
    },
    create(name, commit) {
      if (tags.has(name)) return 'conflict'
      tags.set(name, commit)
      this.created.push(name)
      return 'created'
    },
  }
}

function assignOn(remote, commit, config, extra = {}) {
  return assignVersion({
    sha: commit,
    config,
    listTags: () => remote.list(),
    createTag: (name) => remote.create(name, commit),
    ...extra,
  })
}

describe('assignVersion', () => {
  it('assigns 1.0.0 to the first push and increments the patch on every following push', () => {
    const remote = fakeRemote()
    const config = { major: 1, minor: 0 }
    assert.equal(assignOn(remote, sha(1), config).version, '1.0.0')
    assert.equal(assignOn(remote, sha(2), config).version, '1.0.1')
    const third = assignOn(remote, sha(3), config)
    assert.deepEqual([third.version, third.tag, third.reused], ['1.0.2', 'v1.0.2', false])
  })

  it('reuses the existing version when the workflow is re-run for the same commit', () => {
    const remote = fakeRemote()
    const config = { major: 1, minor: 0 }
    assignOn(remote, sha(1), config)
    assignOn(remote, sha(2), config)
    const rerun = assignOn(remote, sha(1), config)
    assert.deepEqual([rerun.version, rerun.reused], ['1.0.0', true])
    assert.deepEqual(remote.created, ['v1.0.0', 'v1.0.1'], 'a re-run must not create a tag')
  })

  it('restarts the patch at 0 for a new minor and for a new major', () => {
    const remote = fakeRemote([tag('v1.0.0', sha(1)), tag('v1.0.1', sha(2))])
    assert.equal(assignOn(remote, sha(3), { major: 1, minor: 1 }).version, '1.1.0')
    assert.equal(assignOn(remote, sha(4), { major: 1, minor: 1 }).version, '1.1.1')
    assert.equal(assignOn(remote, sha(5), { major: 2, minor: 0 }).version, '2.0.0')
  })

  it('moves to the next patch when a concurrent run claims the same number first', () => {
    const remote = fakeRemote([tag('v1.0.0', sha(1))])
    const logs = []
    let raced = false
    const result = assignVersion({
      sha: sha(3),
      config: { major: 1, minor: 0 },
      listTags: () => remote.list(),
      createTag: (name) => {
        if (!raced) {
          raced = true
          remote.create(name, sha(2)) // the other run wins v1.0.1 in between
        }
        return remote.create(name, sha(3))
      },
      log: (m) => logs.push(m),
    })
    assert.deepEqual([result.version, result.attempts], ['1.0.2', 2])
    assert.equal(remote.tags.get('v1.0.1'), sha(2))
    assert.equal(remote.tags.get('v1.0.2'), sha(3))
    assert.match(logs[0], /claimed by a concurrent run/)
  })

  it('reuses the tag when a concurrent re-run of the SAME commit wins the race', () => {
    const remote = fakeRemote()
    const result = assignVersion({
      sha: sha(1),
      config: { major: 1, minor: 0 },
      listTags: () => remote.list(),
      createTag: (name) => {
        remote.create(name, sha(1)) // the twin run pushed first
        return remote.create(name, sha(1))
      },
    })
    assert.deepEqual([result.version, result.reused], ['1.0.0', true])
  })

  it('gives up after maxAttempts instead of looping forever', () => {
    assert.throws(
      () =>
        assignVersion({
          sha: sha(1),
          config: { major: 1, minor: 0 },
          listTags: () => [],
          createTag: () => 'conflict',
          maxAttempts: 3,
        }),
      /after 3 attempts/,
    )
  })
})

// ── development versions, metadata, environment detection ────────────────────

describe('build metadata', () => {
  it('labels an untagged commit explicitly as a development version', () => {
    assert.equal(developmentVersion({ major: 1, minor: 2 }, 'abc1234def'.padEnd(40, '0')), '1.2.0-dev+abc1234')
    assert.equal(developmentVersion({ major: 1, minor: 2 }, null), '1.2.0-dev')
  })

  it('has exactly the documented fields, with an ISO date without milliseconds', () => {
    const metadata = buildMetadata({
      application: 'bwsb',
      resolution: { version: '1.0.15', sha: 'abc1234'.padEnd(40, 'f'), tag: 'v1.0.15', source: 'remote-tag' },
      date: new Date('2026-12-02T18:00:00.123Z'),
    })
    assert.deepEqual(metadata, {
      application: 'bwsb',
      version: '1.0.15',
      commit: 'abc1234',
      commitSha: 'abc1234'.padEnd(40, 'f'),
      buildDate: '2026-12-02T18:00:00Z',
      tag: 'v1.0.15',
      source: 'remote-tag',
    })
    assert.equal(isoTimestamp(new Date('2026-01-01T00:00:00.999Z')), '2026-01-01T00:00:00Z')
  })

  it('looks tags up remotely on CI/deploy hosts only, unless told otherwise', () => {
    assert.equal(shouldLookupRemote({}), false)
    for (const env of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }, { RENDER: 'true' }, { VERCEL: '1' }]) {
      assert.equal(shouldLookupRemote(env), true, JSON.stringify(env))
    }
    assert.equal(shouldLookupRemote({ CI: 'false' }), false)
    assert.equal(shouldLookupRemote({ VERSION_REMOTE_LOOKUP: 'true' }), true)
    assert.equal(shouldLookupRemote({ CI: 'true', VERSION_REMOTE_LOOKUP: 'false' }), false)
  })

  it('finds the repository slug on GitHub Actions, Render and Vercel, rejecting junk', () => {
    assert.equal(repositorySlug({ GITHUB_REPOSITORY: 'acme/app' }), 'acme/app')
    assert.equal(repositorySlug({ RENDER_GIT_REPO_SLUG: 'acme/api' }), 'acme/api')
    assert.equal(repositorySlug({ VERCEL_GIT_REPO_OWNER: 'acme', VERCEL_GIT_REPO_SLUG: 'web' }), 'acme/web')
    assert.equal(
      repositorySlug({ VERCEL_GIT_PROVIDER: 'gitlab', VERCEL_GIT_REPO_OWNER: 'acme', VERCEL_GIT_REPO_SLUG: 'web' }),
      null,
    )
    assert.equal(repositorySlug({ RENDER_GIT_REPO_SLUG: 'acme/api; rm -rf /' }), null)
    assert.equal(repositorySlug({}), null)
  })
})

// ── end to end, against real git repositories ────────────────────────────────

describe('with real git repositories', () => {
  const saved = {}
  const isolatedEnv = {
    GIT_AUTHOR_NAME: 'Version Test',
    GIT_AUTHOR_EMAIL: 'version-test@example.invalid',
    GIT_COMMITTER_NAME: 'Version Test',
    GIT_COMMITTER_EMAIL: 'version-test@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  let root
  let remote
  let work

  const git = (cwd, ...args) => {
    const result = runGit(args, { cwd })
    if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
    return result.stdout
  }

  const commit = (config, message) => {
    writeFileSync(path.join(work, 'version.json'), `${JSON.stringify(config)}\n`)
    writeFileSync(path.join(work, 'change.txt'), message)
    git(work, 'add', '.')
    git(work, 'commit', '-m', message)
    git(work, 'push', 'origin', 'HEAD:main')
    return git(work, 'rev-parse', 'HEAD')
  }

  /** Run the real CI entry point, exactly as the workflow does. */
  const ciAssign = (commitSha) => {
    const output = path.join(root, `github-output-${commitSha.slice(0, 7)}-${Date.now()}`)
    writeFileSync(output, '')
    const run = spawnSync(process.execPath, [path.join(SCRIPTS, 'assign-version.mjs'), '--sha', commitSha], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: output },
    })
    assert.equal(run.status, 0, `assign-version failed:\n${run.stdout}\n${run.stderr}`)
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    )
  }

  const remoteTagNames = () => listRemoteTags({ cwd: work }).tags.map((t) => t.name).sort()

  before(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'semver-test-'))
    const emptyConfig = path.join(root, 'empty-gitconfig')
    writeFileSync(emptyConfig, '')
    for (const [key, value] of Object.entries({ ...isolatedEnv, GIT_CONFIG_GLOBAL: emptyConfig })) {
      saved[key] = process.env[key]
      process.env[key] = value
    }
    remote = path.join(root, 'remote.git')
    work = path.join(root, 'work')
    git(root, 'init', '--quiet', '--bare', '-b', 'main', remote)
    git(root, 'clone', '--quiet', remote, work)
  })

  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })

  it('CI tags the first push v1.0.0, then v1.0.1, and reuses on a re-run', () => {
    const first = commit({ major: 1, minor: 0 }, 'first')
    assert.deepEqual(ciAssign(first), { version: '1.0.0', tag: 'v1.0.0', reused: 'false', commit: first })

    const second = commit({ major: 1, minor: 0 }, 'second')
    assert.equal(ciAssign(second).version, '1.0.1')

    const rerun = ciAssign(first)
    assert.deepEqual([rerun.version, rerun.reused], ['1.0.0', 'true'])
    assert.deepEqual(remoteTagNames(), ['v1.0.0', 'v1.0.1'])

    // Annotated, and pointing at the right commit.
    assert.equal(git(remote, 'cat-file', '-t', 'v1.0.1'), 'tag')
    assert.equal(git(remote, 'rev-parse', 'v1.0.1^{commit}'), second)
  })

  it('CI restarts the patch at 0 when version.json moves to a new minor', () => {
    const bumped = commit({ major: 1, minor: 1 }, 'minor bump')
    assert.equal(ciAssign(bumped).version, '1.1.0')
    const next = commit({ major: 1, minor: 1 }, 'after bump')
    assert.equal(ciAssign(next).version, '1.1.1')
  })

  it('two runs racing for the same patch end up with distinct, consecutive versions', () => {
    const contender = path.join(root, 'contender')
    git(root, 'clone', '--quiet', remote, contender)
    const theirs = commit({ major: 1, minor: 1 }, 'racer B')
    const mine = commit({ major: 1, minor: 1 }, 'racer A')
    const stale = listRemoteTags({ cwd: work }).tags // read BEFORE the other run pushes

    // The other run (another checkout) claims v1.1.2 in between.
    git(contender, 'fetch', '--quiet', 'origin')
    assert.equal(
      createRemoteTag({ cwd: contender, tag: 'v1.1.2', sha: theirs, message: 'contender' }),
      'created',
    )

    let calls = 0
    const result = assignVersion({
      sha: mine,
      config: { major: 1, minor: 1 },
      listTags: () => (calls++ === 0 ? stale : listRemoteTags({ cwd: work }).tags),
      createTag: (name) => createRemoteTag({ cwd: work, tag: name, sha: mine, message: 'racer A' }),
    })
    assert.deepEqual([result.version, result.attempts], ['1.1.3', 2])
    assert.equal(git(remote, 'rev-parse', 'v1.1.2^{commit}'), theirs, 'the winner keeps its tag')
    assert.equal(git(remote, 'rev-parse', 'v1.1.3^{commit}'), mine)
  })

  it('the build reports the tag of the exact commit, from local tags or from the remote', () => {
    const head = git(work, 'rev-parse', 'HEAD') // tagged v1.1.3 above
    git(work, 'fetch', '--quiet', '--tags', 'origin')
    const local = generateBuildInfo({ cwd: work, env: { VERSION_REMOTE_LOOKUP: 'false' } })
    assert.deepEqual([local.application, local.version, local.source, local.commitSha], [APPLICATION, '1.1.3', 'local-tag', head])

    // A tagless shallow-ish clone, like Render's or Vercel's.
    const tagless = path.join(root, 'tagless')
    git(root, 'clone', '--quiet', '--no-tags', '--depth', '1', pathToFileURL(remote).href, tagless)
    const offline = generateBuildInfo({ cwd: tagless, env: { VERSION_REMOTE_LOOKUP: 'false' } })
    assert.equal(offline.version, `1.1.0-dev+${head.slice(0, 7)}`)
    assert.equal(offline.source, 'development')
    const online = generateBuildInfo({ cwd: tagless, env: { VERSION_REMOTE_LOOKUP: 'true' } })
    assert.deepEqual([online.version, online.source, online.tag], ['1.1.3', 'remote-tag', 'v1.1.3'])
  })

  it('an untagged commit builds as a development version and creates no tag', () => {
    const before = remoteTagNames()
    writeFileSync(path.join(work, 'change.txt'), 'local work, not pushed')
    git(work, 'commit', '-am', 'local only')
    const head = git(work, 'rev-parse', 'HEAD')
    const metadata = generateBuildInfo({ cwd: work, env: { VERSION_REMOTE_LOOKUP: 'true' } })
    assert.equal(metadata.version, `1.1.0-dev+${head.slice(0, 7)}`)
    assert.equal(metadata.tag, null)
    assert.deepEqual(remoteTagNames(), before)
  })

  it('without a .git directory it falls back to the platform commit variable', () => {
    const bare = path.join(root, 'no-git')
    mkdirSync(bare)
    writeFileSync(path.join(bare, 'version.json'), '{"major":3,"minor":4}')
    const metadata = generateBuildInfo({
      cwd: bare,
      env: { RENDER_GIT_COMMIT: sha(0xbeef), VERSION_REMOTE_LOOKUP: 'false' },
    })
    assert.equal(metadata.version, '3.4.0-dev+0000000')
    assert.equal(metadata.commitSha, sha(0xbeef))
  })

  it('refuses a build whose version differs from the one CI assigned', () => {
    assert.throws(
      () => generateBuildInfo({ cwd: work, env: { VERSION_REMOTE_LOOKUP: 'false', EXPECTED_APP_VERSION: '9.9.9' } }),
      /CI assigned 9\.9\.9/,
    )
  })

  it('writes metadata that contains no secret from the environment', () => {
    const token = 'ghp_SHOULD_NEVER_APPEAR_1234567890'
    const metadata = generateBuildInfo({
      cwd: work,
      env: { VERSION_REMOTE_LOOKUP: 'false', VERSION_GITHUB_TOKEN: token, DATABASE_URL: 'postgres://u:p@h/db' },
    })
    const file = path.join(root, 'out', 'build-info.json')
    writeBuildInfo(metadata, file)
    const written = readFileSync(file, 'utf8')
    assert.deepEqual(JSON.parse(written), metadata)
    assert.ok(!written.includes(token) && !written.includes('postgres://'))
  })
})
