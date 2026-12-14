/**
 * Identify the semantic version of the EXACT commit being built and write the
 * build metadata the compiled code serves from GET /version.
 *
 *   node scripts/generate-version.mjs                 → dist/build-info.json
 *   node scripts/generate-version.mjs --out <file>    → another location
 *   node scripts/generate-version.mjs --print         → stdout only, writes nothing
 *
 * Runs as the first step of `npm run build`, so every build — CI, Render, a
 * Docker image, a local `npm run build` — carries its own metadata. It only
 * READS tags: a commit without a version tag builds as `X.Y.0-dev+<sha7>`, and
 * nothing is tagged or incremented. Versions are assigned by
 * scripts/assign-version.mjs in the "Generate Version" CI job; see the README.
 *
 * Provided metadata — for builds without a .git directory, i.e. Docker
 * (`.dockerignore` excludes .git), passed as `--build-arg`s:
 *   GIT_COMMIT             full SHA of the commit being built. Used instead of
 *                          `git rev-parse HEAD`; its version is still looked up
 *                          from the tags unless APP_VERSION is given too.
 *   APP_VERSION            the release version CI assigned to that commit
 *                          (1.0.15 or v1.0.15). Used as-is, without reading tags.
 * Unset, empty, "unknown" and "dev" (the Dockerfile ARG defaults) mean "not
 * provided": the build falls back to git exactly as before. Any other value
 * must be well-formed, or the build fails.
 *
 * Optional environment:
 *   VERSION_REMOTE_LOOKUP  true|false — force/skip reading tags from the remote
 *                          (default: on in CI/Render/Vercel, off locally).
 *   VERSION_GITHUB_TOKEN   read-only token, only needed when the repository is
 *                          private AND the build host has no usable git remote.
 *   EXPECTED_APP_VERSION   fail the build unless it resolves to exactly this.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  buildMetadata,
  formatVersion,
  parseVersionTag,
  readVersionConfig,
  resolveCommitSha,
  resolveVersion,
  SHA_PATTERN,
  shortSha,
  tagName,
  VERSION_FILE,
} from './versioning.mjs'

export const APPLICATION = 'bwsb'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Next to the compiled server: dist/lib/buildInfo.js reads ../build-info.json. */
export const DEFAULT_OUTPUT = path.join(ROOT, 'dist', 'build-info.json')

/** The Dockerfile's `ARG GIT_COMMIT=unknown` / `ARG APP_VERSION=dev` defaults: "not provided". */
const PLACEHOLDERS = new Set(['', 'unknown', 'dev'])

const log = (message) => console.log(`[version] ${message}`)

function providedValue(env, key) {
  const value = env[key]?.trim() ?? ''
  return PLACEHOLDERS.has(value.toLowerCase()) ? null : value
}

/**
 * GIT_COMMIT and APP_VERSION from the environment. A placeholder yields null
 * (fall back to git); a malformed value throws, because a pipeline passing a
 * wrong value would otherwise ship a build that reports the wrong release.
 *
 * @returns {{ sha: string | null, release: { major: number, minor: number, patch: number } | null }}
 */
export function readProvidedMetadata(env = process.env) {
  const commit = providedValue(env, 'GIT_COMMIT')?.toLowerCase() ?? null
  if (commit && !SHA_PATTERN.test(commit)) {
    throw new Error(
      `GIT_COMMIT=${JSON.stringify(env.GIT_COMMIT)} is not a full commit SHA (40 or 64 hex characters). ` +
        'Pass the output of `git rev-parse HEAD`, or leave it unset/"unknown" to resolve the commit from git.',
    )
  }

  const version = providedValue(env, 'APP_VERSION')
  // Same grammar as a release tag: MAJOR.MINOR.PATCH, no leading zeros, no pre-release suffix.
  const release = version ? parseVersionTag(version.startsWith('v') ? version : `v${version}`) : null
  if (version && !release) {
    throw new Error(
      `APP_VERSION=${JSON.stringify(env.APP_VERSION)} is not a release version MAJOR.MINOR.PATCH ` +
        '(e.g. 1.0.15 or v1.0.15). Leave it unset/"dev" for a development build.',
    )
  }
  return { sha: commit, release }
}

/**
 * The version resolution of this build: the provided metadata when there is
 * any, otherwise the git/tag mechanism of versioning.mjs.
 */
export function resolveBuildVersion({ cwd = ROOT, env = process.env } = {}) {
  const { sha: providedSha, release } = readProvidedMetadata(env)

  if (!release) {
    if (providedSha) log(`commit ${shortSha(providedSha)} from GIT_COMMIT`)
    return resolveVersion({ cwd, env, log, sha: providedSha })
  }

  // A release version still has to belong to the series this checkout declares.
  const config = readVersionConfig(path.join(cwd, VERSION_FILE))
  const version = formatVersion(release)
  if (release.major !== config.major || release.minor !== config.minor) {
    throw new Error(
      `APP_VERSION=${version} is outside the ${config.major}.${config.minor} series of ${VERSION_FILE}. ` +
        'Was it built from a different commit than the one CI versioned?',
    )
  }
  // ...and to a known commit: a release reporting commit "unknown" is not a release.
  const sha = providedSha ?? resolveCommitSha({ cwd, env }).sha
  if (!sha) {
    throw new Error(
      `APP_VERSION=${version} was provided without a commit: GIT_COMMIT is unset and there is no .git or ` +
        'platform commit variable. Pass GIT_COMMIT=<full sha> together with APP_VERSION.',
    )
  }
  log(`version ${version} from APP_VERSION, commit ${shortSha(sha)}${providedSha ? ' from GIT_COMMIT' : ''}`)
  return { version, sha, tag: tagName(version), source: 'environment', config }
}

/**
 * Resolve the version of the commit being built and return its metadata.
 * Throws on an invalid version.json, malformed GIT_COMMIT/APP_VERSION, or an
 * EXPECTED_APP_VERSION mismatch; an unreachable remote is NOT an error — it
 * yields a dev version.
 */
export function generateBuildInfo({ cwd = ROOT, env = process.env, now = new Date() } = {}) {
  const resolution = resolveBuildVersion({ cwd, env })
  if (resolution.source === 'development') log(`development build: ${resolution.reason}`)
  const metadata = buildMetadata({ application: APPLICATION, resolution, date: now })

  const expected = env.EXPECTED_APP_VERSION?.trim()
  if (expected && expected !== metadata.version) {
    throw new Error(
      `this build resolved to ${metadata.version} but CI assigned ${expected} to commit ${metadata.commit}. ` +
        'Refusing to ship a build that would report the wrong version.',
    )
  }
  return metadata
}

export function writeBuildInfo(metadata, file = DEFAULT_OUTPUT) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(metadata, null, 2)}\n`)
}

function parseArgs(argv) {
  const options = { out: DEFAULT_OUTPUT, print: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--print') options.print = true
    else if (argv[i] === '--out' && argv[i + 1]) options.out = path.resolve(argv[++i])
    else throw new Error(`unknown argument: ${argv[i]} (expected --out <file> or --print)`)
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const metadata = generateBuildInfo()
  if (options.print) {
    console.log(JSON.stringify(metadata, null, 2))
    return
  }
  writeBuildInfo(metadata, options.out)
  log(
    `${APPLICATION} v${metadata.version} (commit ${metadata.commit}, ${metadata.source}) → ` +
      path.relative(process.cwd(), options.out),
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(`[version] ${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  }
}
