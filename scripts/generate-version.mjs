/**
 * Identify the semantic version of the EXACT commit being built and write the
 * build metadata the compiled code serves from GET /version.
 *
 *   node scripts/generate-version.mjs                 → dist/build-info.json
 *   node scripts/generate-version.mjs --out <file>    → another location
 *   node scripts/generate-version.mjs --print         → stdout only, writes nothing
 *
 * Runs as the first step of `npm run build`, so every build — CI, Render, a
 * local `npm run build` — carries its own metadata. It only READS tags: a
 * commit without a version tag builds as `X.Y.0-dev+<sha7>`, and nothing is
 * tagged or incremented. Versions are assigned by scripts/assign-version.mjs in
 * the "Generate Version" CI job; see the README.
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

import { buildMetadata, resolveVersion } from './versioning.mjs'

export const APPLICATION = 'bwsb'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Next to the compiled server: dist/lib/buildInfo.js reads ../build-info.json. */
export const DEFAULT_OUTPUT = path.join(ROOT, 'dist', 'build-info.json')

const log = (message) => console.log(`[version] ${message}`)

/**
 * Resolve the version of the commit checked out in `cwd` and return its
 * metadata. Throws on an invalid version.json or an EXPECTED_APP_VERSION
 * mismatch; an unreachable remote is NOT an error — it yields a dev version.
 */
export function generateBuildInfo({ cwd = ROOT, env = process.env, now = new Date() } = {}) {
  const resolution = resolveVersion({ cwd, env, log })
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
