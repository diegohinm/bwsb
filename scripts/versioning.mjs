/**
 * Semantic versioning core — shared by generate-version.mjs (every build) and
 * assign-version.mjs (CI, push to main only).
 *
 * THE MODEL
 *   version.json     { "major": X, "minor": Y }    edited by hand, and only by hand
 *   git tag vX.Y.Z   assigned by CI to exactly ONE commit; Z is the patch
 *
 * A commit's version is the tag that points at it, nothing else. The patch is
 * never stored in a file and never derived from a run number: CI computes it as
 * "highest vX.Y.* tag + 1" (or 0 for a new X.Y), so changing major or minor
 * restarts the count on its own. Tags are the persistent history.
 *
 * A commit without a tag in its X.Y series is a DEVELOPMENT build and is
 * reported as `X.Y.0-dev+<sha7>`. Builds never create tags and never bump
 * anything — only assign-version.mjs does, in CI.
 *
 * Dependency-free (node builtins only) so the CI job can run it without
 * `npm ci`. The same file lives in bwsb and fwsb: keep the two copies identical.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

export const VERSION_FILE = 'version.json'

const TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
/** A full commit SHA, lowercase: SHA-1 (40) or SHA-256 (64) hex characters. */
export const SHA_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/
const SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
/** `<sha>\trefs/tags/<name>` or the peeled `<sha>\trefs/tags/<name>^{}`. */
const TAG_REF_LINE = /^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})\s+refs\/tags\/(.+?)(\^\{\})?$/

// ── version.json ─────────────────────────────────────────────────────────────

/** Windows editors may save JSON with a byte-order mark; JSON.parse rejects it. */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Validate the contents of version.json. Only `major` and `minor` are read;
 * a `patch` key is rejected outright, because someone editing it by hand would
 * reasonably expect it to do something, and it would not.
 */
export function parseVersionConfig(raw, source = VERSION_FILE) {
  let data = raw
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(stripBom(raw))
    } catch (err) {
      throw new Error(`${source} is not valid JSON: ${err instanceof Error ? err.message : err}`, { cause: err })
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${source} must be a JSON object like { "major": 1, "minor": 0 }.`)
  }
  if ('patch' in data) {
    throw new Error(
      `${source} must not contain "patch": the patch number is assigned automatically ` +
        'by CI (git tags) on every push to main.',
    )
  }
  for (const key of ['major', 'minor']) {
    const value = data[key]
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${source}: "${key}" must be a non-negative integer (got ${JSON.stringify(value)}).`)
    }
  }
  return { major: data.major, minor: data.minor }
}

export function readVersionConfig(file) {
  return parseVersionConfig(readFileSync(file, 'utf8'), file)
}

// ── versions and tags ────────────────────────────────────────────────────────

export function formatVersion({ major, minor, patch }) {
  return `${major}.${minor}.${patch}`
}

export function tagName(version) {
  return `v${version}`
}

/** `v1.2.3` → { major: 1, minor: 2, patch: 3 }. Anything else (v1.2, v1.2.3-rc1, 1.2.3) → null. */
export function parseVersionTag(name) {
  const match = TAG_PATTERN.exec(name)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

/**
 * The tags of ONE major.minor series, lowest patch first.
 * @param {Array<{ name: string, sha: string }>} tags
 */
export function seriesTags(tags, { major, minor }) {
  const out = []
  for (const tag of tags) {
    const parsed = parseVersionTag(tag.name)
    if (!parsed || parsed.major !== major || parsed.minor !== minor) continue
    out.push({ name: tag.name, sha: tag.sha.toLowerCase(), version: formatVersion(parsed), ...parsed })
  }
  return out.sort((a, b) => a.patch - b.patch)
}

/**
 * The version already assigned to `sha` in its major.minor series, or null.
 * If a commit somehow carries two tags of the series, the highest wins.
 */
export function findVersionForCommit(tags, sha, config) {
  if (!sha) return null
  const target = sha.toLowerCase()
  const matches = seriesTags(tags, config).filter((tag) => tag.sha === target)
  return matches.length > 0 ? matches[matches.length - 1] : null
}

/** Next patch for a series: one past the highest existing tag, or 0 for a new major.minor. */
export function nextPatch(tags, config) {
  const series = seriesTags(tags, config)
  return series.length > 0 ? series[series.length - 1].patch + 1 : 0
}

/**
 * Non-fatal oddities worth printing in CI: the commit carries a version tag of
 * a different series, or version.json points below a series that already exists.
 */
export function seriesWarnings(tags, sha, { major, minor }) {
  const warnings = []
  const target = sha?.toLowerCase()
  for (const tag of tags) {
    const parsed = parseVersionTag(tag.name)
    if (!parsed) continue
    if (tag.sha.toLowerCase() === target && (parsed.major !== major || parsed.minor !== minor)) {
      warnings.push(
        `commit ${shortSha(target)} also carries ${tag.name}, outside the ${major}.${minor} series in version.json — ignored.`,
      )
    }
  }
  const higher = tags
    .map((tag) => parseVersionTag(tag.name))
    .filter((parsed) => parsed && (parsed.major > major || (parsed.major === major && parsed.minor > minor)))
  if (higher.length > 0) {
    const top = higher.sort((a, b) => b.major - a.major || b.minor - a.minor)[0]
    warnings.push(
      `version.json says ${major}.${minor} but tags of a newer series exist (v${top.major}.${top.minor}.*). ` +
        'Was major/minor lowered by mistake?',
    )
  }
  return warnings
}

export function shortSha(sha) {
  return sha ? sha.slice(0, 7).toLowerCase() : 'unknown'
}

/** Explicitly NOT a release: `1.2.0-dev+abc1234` (SemVer pre-release + build metadata). */
export function developmentVersion({ major, minor }, sha) {
  return `${major}.${minor}.0-dev${sha ? `+${shortSha(sha)}` : ''}`
}

/** ISO-8601 in UTC without milliseconds: 2026-12-02T18:00:00Z. */
export function isoTimestamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * The build metadata file. Built field by field from the resolution — never by
 * spreading an environment or config object — so nothing private can leak in.
 */
export function buildMetadata({ application, resolution, date = new Date() }) {
  return {
    application,
    version: resolution.version,
    commit: shortSha(resolution.sha),
    commitSha: resolution.sha ?? null,
    buildDate: isoTimestamp(date),
    tag: resolution.tag ?? null,
    source: resolution.source,
  }
}

// ── git ──────────────────────────────────────────────────────────────────────

/**
 * Run git synchronously. Never throws: callers decide what a failure means.
 * Prompts are disabled so a missing credential fails fast instead of hanging a
 * build waiting for input that will never come.
 */
export function runGit(args, { cwd, timeoutMs = 15_000, env = {} } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...env },
  })
  const stderr = (result.stderr ?? '').trim()
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: stderr || (result.error ? result.error.message : ''),
  }
}

/**
 * The commit being built. The checkout itself is the truth; the platform
 * variables are only consulted when there is no usable .git directory (Render
 * may not keep one).
 */
export function resolveCommitSha({ cwd, env = process.env } = {}) {
  const head = runGit(['rev-parse', 'HEAD'], { cwd })
  if (head.ok && SHA_PATTERN.test(head.stdout.toLowerCase())) {
    return { sha: head.stdout.toLowerCase(), source: 'git' }
  }
  for (const key of ['RENDER_GIT_COMMIT', 'VERCEL_GIT_COMMIT_SHA', 'GITHUB_SHA']) {
    const value = env[key]?.trim().toLowerCase()
    if (value && SHA_PATTERN.test(value)) return { sha: value, source: key }
  }
  return { sha: null, source: 'none' }
}

/**
 * Parse `git ls-remote --tags` / `git show-ref --tags --dereference` output.
 * Annotated tags appear twice; the peeled `^{}` line names the commit, which is
 * the one that matters.
 */
export function parseTagRefs(output) {
  const direct = new Map()
  const peeled = new Map()
  for (const line of output.split(/\r?\n/)) {
    const match = TAG_REF_LINE.exec(line.trim())
    if (!match) continue
    ;(match[3] ? peeled : direct).set(match[2], match[1].toLowerCase())
  }
  const names = new Set([...direct.keys(), ...peeled.keys()])
  return [...names].map((name) => ({ name, sha: peeled.get(name) ?? direct.get(name) }))
}

export function listLocalTags({ cwd } = {}) {
  // Exits 1 when the repository has no tags at all: that is "no tags", not an error.
  const result = runGit(['show-ref', '--tags', '--dereference'], { cwd })
  return result.ok ? parseTagRefs(result.stdout) : []
}

/**
 * Extra git config passed through the environment (GIT_CONFIG_COUNT/KEY/VALUE)
 * rather than on the command line, so a token never appears in a process list.
 */
function authEnv(remote, token) {
  if (!token || !remote.startsWith('https://github.com/')) return {}
  const index = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64')
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'http.https://github.com/.extraheader',
    [`GIT_CONFIG_VALUE_${index}`]: `AUTHORIZATION: basic ${basic}`,
  }
}

function redact(text, secret) {
  return secret ? text.split(secret).join('***') : text
}

/** Tags as the remote sees them right now. `remote` is a remote name or a URL. */
export function listRemoteTags({ cwd, remote = 'origin', token, timeoutMs = 15_000 } = {}) {
  const result = runGit(['ls-remote', '--tags', remote], { cwd, timeoutMs, env: authEnv(remote, token) })
  if (!result.ok) return { ok: false, error: redact(result.stderr, token) || 'git ls-remote failed' }
  return { ok: true, tags: parseTagRefs(result.stdout) }
}

/**
 * Create an annotated tag on `sha` and push it. A tag push is atomic on the
 * server: it fails if the name already exists, so two concurrent runs can never
 * both own the same version.
 *
 * @returns {'created' | 'conflict'} conflict = somebody else pushed this name first.
 */
export function createRemoteTag({
  cwd,
  remote = 'origin',
  tag,
  sha,
  message,
  identity = { name: 'github-actions[bot]', email: '41898282+github-actions[bot]@users.noreply.github.com' },
}) {
  runGit(['tag', '-d', tag], { cwd }) // a leftover from an earlier attempt in this checkout
  const created = runGit(
    ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`, 'tag', '-a', tag, '-m', message, sha],
    { cwd },
  )
  if (!created.ok) throw new Error(`git tag ${tag} failed: ${created.stderr}`)

  const pushed = runGit(['push', remote, `refs/tags/${tag}`], { cwd, timeoutMs: 60_000 })
  if (pushed.ok) return 'created'

  runGit(['tag', '-d', tag], { cwd })
  // Decide from the remote's state, not from git's (localized) error text.
  const after = listRemoteTags({ cwd, remote })
  if (after.ok && after.tags.some((existing) => existing.name === tag)) return 'conflict'
  throw new Error(`git push ${tag} failed: ${pushed.stderr}`)
}

// ── CI: assign a version to a pushed commit ──────────────────────────────────

/**
 * Give `sha` a version, or return the one it already has.
 *
 * Optimistic concurrency: read the tags, claim the next patch, and if the push
 * loses a race, read again and try the following number. Re-running a workflow
 * for a commit that already has a version finds the tag and creates nothing.
 *
 * @param {object} options
 * @param {string} options.sha
 * @param {{ major: number, minor: number }} options.config
 * @param {() => Array<{ name: string, sha: string }>} options.listTags
 * @param {(tag: string) => 'created' | 'conflict'} options.createTag
 */
export function assignVersion({ sha, config, listTags, createTag, maxAttempts = 5, log = () => {} }) {
  let tags = listTags()
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const existing = findVersionForCommit(tags, sha, config)
    if (existing) {
      return { version: existing.version, tag: existing.name, reused: true, attempts: attempt, tags }
    }
    const version = formatVersion({ ...config, patch: nextPatch(tags, config) })
    const tag = tagName(version)
    const outcome = createTag(tag)
    if (outcome === 'created') return { version, tag, reused: false, attempts: attempt, tags }
    if (outcome !== 'conflict') throw new Error(`createTag returned an unexpected outcome: ${String(outcome)}`)
    log(`${tag} was claimed by a concurrent run; re-reading tags (attempt ${attempt}/${maxAttempts}).`)
    tags = listTags()
  }
  throw new Error(`Could not assign a version to ${shortSha(sha)} after ${maxAttempts} attempts.`)
}

// ── build time: identify the version of the commit being built ──────────────

/**
 * Remote lookups cost a network round-trip, so they run where they are needed
 * — CI and deploy platforms, whose clones are shallow and usually tagless — and
 * not on a developer's machine, where `git fetch --tags` is the right fix.
 * VERSION_REMOTE_LOOKUP=true|false overrides the detection either way.
 */
export function shouldLookupRemote(env = process.env) {
  const flag = env.VERSION_REMOTE_LOOKUP?.trim().toLowerCase()
  if (flag === 'true' || flag === '1') return true
  if (flag === 'false' || flag === '0') return false
  return ['CI', 'GITHUB_ACTIONS', 'RENDER', 'VERCEL'].some((key) => {
    const value = env[key]?.trim().toLowerCase()
    return Boolean(value) && value !== 'false' && value !== '0'
  })
}

/** owner/repo of the GitHub repository being built, from whichever platform is building it. */
export function repositorySlug(env = process.env) {
  const vercel =
    env.VERCEL_GIT_REPO_OWNER && env.VERCEL_GIT_REPO_SLUG && (env.VERCEL_GIT_PROVIDER ?? 'github') === 'github'
      ? `${env.VERCEL_GIT_REPO_OWNER}/${env.VERCEL_GIT_REPO_SLUG}`
      : undefined
  const candidates = [env.VERSION_REPOSITORY, env.GITHUB_REPOSITORY, env.RENDER_GIT_REPO_SLUG, vercel]
  return candidates.map((value) => value?.trim()).find((value) => value && SLUG_PATTERN.test(value)) ?? null
}

/**
 * Where to ask for tags, in order: the checkout's own `origin`, then the GitHub
 * repository over HTTPS. The second covers platforms that keep no usable .git
 * remote; a public repository needs no credential, a private one reads
 * VERSION_GITHUB_TOKEN (read-only "Contents" permission is enough). The token is
 * sent as a header through the environment and is never written anywhere.
 */
export function remoteCandidates({ cwd, env = process.env } = {}) {
  const candidates = []
  if (runGit(['remote', 'get-url', 'origin'], { cwd }).ok) {
    candidates.push({ remote: 'origin', label: 'origin' })
  }
  const slug = repositorySlug(env)
  if (slug) {
    candidates.push({
      remote: `https://github.com/${slug}.git`,
      label: `github.com/${slug}`,
      token: env.VERSION_GITHUB_TOKEN?.trim() || undefined,
    })
  }
  return candidates
}

/**
 * The version of the commit checked out in `cwd` — or of `sha`, when the
 * caller already knows which commit is being built (a Docker build has no
 * .git to ask).
 *
 * 1. a vX.Y.* tag on that commit among the local tags;
 * 2. otherwise (CI / deploy platforms only) the remote's tags — the first
 *    remote that answers is authoritative;
 * 3. otherwise a development version. Never creates or moves a tag.
 */
export function resolveVersion({ cwd = process.cwd(), env = process.env, log = () => {}, sha: knownSha } = {}) {
  const config = readVersionConfig(path.join(cwd, VERSION_FILE))
  const sha = knownSha ?? resolveCommitSha({ cwd, env }).sha
  const development = (reason) => ({
    version: developmentVersion(config, sha),
    sha,
    tag: null,
    source: 'development',
    reason,
    config,
  })
  if (!sha) return development('commit SHA unavailable (no .git and no platform variable)')

  const local = findVersionForCommit(listLocalTags({ cwd }), sha, config)
  if (local) return { version: local.version, sha, tag: local.name, source: 'local-tag', config }

  if (!shouldLookupRemote(env)) {
    return development('no local version tag on this commit (remote lookup disabled)')
  }
  for (const candidate of remoteCandidates({ cwd, env })) {
    const listed = listRemoteTags({ cwd, remote: candidate.remote, token: candidate.token })
    if (!listed.ok) {
      log(`could not list tags from ${candidate.label}: ${listed.error.split('\n')[0]}`)
      continue
    }
    const remote = findVersionForCommit(listed.tags, sha, config)
    if (remote) return { version: remote.version, sha, tag: remote.name, source: 'remote-tag', config }
    return development(`${candidate.label} has no v${config.major}.${config.minor}.* tag on this commit`)
  }
  return development('no reachable remote to read tags from')
}
