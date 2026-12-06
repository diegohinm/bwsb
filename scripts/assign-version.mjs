/**
 * CI ONLY — the "Generate Version" job, on a push to main.
 *
 * Gives the pushed commit its version tag (vMAJOR.MINOR.PATCH) or, when the
 * commit already has one (a re-run), reuses it without creating anything.
 *
 *   node scripts/assign-version.mjs [--sha <sha>] [--remote <name>] [--dry-run]
 *
 * - MAJOR.MINOR come from version.json AS COMMITTED in that sha.
 * - PATCH is the highest existing vMAJOR.MINOR.* tag + 1, or 0 for a new series.
 * - The tag is pushed without --force: if another run claimed the same number
 *   first, the push is rejected and the next number is tried (see
 *   assignVersion). Nothing is committed, so no workflow is re-triggered.
 *
 * Writes `version`, `tag`, `reused` and `commit` to $GITHUB_OUTPUT when set.
 */
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  assignVersion,
  createRemoteTag,
  listRemoteTags,
  parseVersionConfig,
  runGit,
  seriesWarnings,
  shortSha,
  VERSION_FILE,
} from './versioning.mjs'

const APPLICATION = 'bwsb'

function parseArgs(argv) {
  const options = { sha: undefined, remote: 'origin', dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') options.dryRun = true
    else if (argv[i] === '--sha' && argv[i + 1]) options.sha = argv[++i]
    else if (argv[i] === '--remote' && argv[i + 1]) options.remote = argv[++i]
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const cwd = process.cwd()

  const sha = (options.sha ?? process.env.GITHUB_SHA ?? runGit(['rev-parse', 'HEAD'], { cwd }).stdout)
    .trim()
    .toLowerCase()
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(sha)) throw new Error(`not a full commit SHA: "${sha}"`)

  // version.json of THAT commit, not of whatever happens to be on disk.
  const committed = runGit(['show', `${sha}:${VERSION_FILE}`], { cwd })
  if (!committed.ok) throw new Error(`cannot read ${VERSION_FILE} at ${shortSha(sha)}: ${committed.stderr}`)
  const config = parseVersionConfig(committed.stdout, `${VERSION_FILE}@${shortSha(sha)}`)

  const listTags = () => {
    const listed = listRemoteTags({ cwd, remote: options.remote, timeoutMs: 30_000 })
    if (!listed.ok) throw new Error(`cannot list tags on ${options.remote}: ${listed.error}`)
    return listed.tags
  }
  const createTag = options.dryRun
    ? () => 'created'
    : (tag) =>
        createRemoteTag({
          cwd,
          remote: options.remote,
          tag,
          sha,
          message: `${APPLICATION} ${tag}\n\nCommit: ${sha}`,
        })

  const result = assignVersion({ sha, config, listTags, createTag, log: (m) => console.log(`[version] ${m}`) })
  for (const warning of seriesWarnings(result.tags, sha, config)) console.log(`::warning::${warning}`)

  const verb = result.reused ? 'reusing existing' : options.dryRun ? 'would create' : 'created'
  console.log(`[version] ${APPLICATION}: ${verb} ${result.tag} for commit ${shortSha(sha)}`)

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${result.version}\ntag=${result.tag}\nreused=${result.reused}\ncommit=${sha}\n`,
    )
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  }
}
