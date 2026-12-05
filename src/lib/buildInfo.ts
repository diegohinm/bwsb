import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { BRANDING } from "../config/branding.js";

/**
 * Which build of bwsb this process is running — served by GET /version and
 * printed at API and worker startup.
 *
 * `npm run build` runs scripts/generate-version.mjs before tsc, which resolves
 * the version of the EXACT commit being compiled (its vX.Y.Z git tag, or a
 * `X.Y.0-dev+<sha>` development version) and writes dist/build-info.json. This
 * module lives at dist/lib/ once compiled, so that file is `../build-info.json`
 * from here, and it describes the code that is actually running — not the
 * latest tag on GitHub.
 *
 * Under `tsx` (npm run dev / tests) there is no compiled build: the module sits
 * in src/lib/, no build-info.json is next to it, and the process reports a
 * development version from version.json plus the checkout's commit.
 */

export interface BuildInfo {
  application: string;
  version: string;
  commit: string;
  buildDate: string;
}

/** dist/build-info.json when compiled; src/build-info.json (absent) under tsx. */
const BUILD_INFO_FILE = fileURLToPath(new URL("../build-info.json", import.meta.url));
/** The repository root is two levels up from both src/lib and dist/lib. */
const VERSION_FILE = fileURLToPath(new URL("../../version.json", import.meta.url));

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{7,64}|unknown)$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/**
 * Validate a parsed build-info.json and keep ONLY the public fields. Anything
 * else in the file — present or future — never reaches a response.
 */
export function parseBuildInfo(raw: unknown): BuildInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const { application, version, commit, buildDate } = raw as Record<string, unknown>;
  if (typeof application !== "string" || application.length === 0) return null;
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) return null;
  if (typeof commit !== "string" || !COMMIT_PATTERN.test(commit)) return null;
  if (typeof buildDate !== "string" || !DATE_PATTERN.test(buildDate)) return null;
  return { application, version, commit, buildDate };
}

/** Windows editors may save JSON with a byte-order mark; JSON.parse rejects it. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(stripBom(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function currentCommit(env: NodeJS.ProcessEnv): string {
  const fromPlatform = env.RENDER_GIT_COMMIT?.trim().toLowerCase();
  if (fromPlatform && /^[0-9a-f]{7,64}$/.test(fromPlatform)) return fromPlatform.slice(0, 7);
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
      windowsHide: true,
    })
      .trim()
      .toLowerCase();
    return /^[0-9a-f]{40,64}$/.test(sha) ? sha.slice(0, 7) : "unknown";
  } catch {
    return "unknown";
  }
}

/** Same format as scripts/versioning.mjs#developmentVersion. */
export function developmentBuildInfo(options: {
  versionFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
} = {}): BuildInfo {
  const raw = readJson(options.versionFile ?? VERSION_FILE) as { major?: unknown; minor?: unknown } | null;
  const major = Number.isSafeInteger(raw?.major) ? Number(raw?.major) : 0;
  const minor = Number.isSafeInteger(raw?.minor) ? Number(raw?.minor) : 0;
  const commit = currentCommit(options.env ?? process.env);
  return {
    application: BRANDING.backendName,
    version: `${major}.${minor}.0-dev${commit === "unknown" ? "" : `+${commit}`}`,
    commit,
    buildDate: (options.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

export function loadBuildInfo(options: {
  buildInfoFile?: string;
  versionFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
} = {}): BuildInfo {
  return (
    parseBuildInfo(readJson(options.buildInfoFile ?? BUILD_INFO_FILE)) ??
    developmentBuildInfo(options)
  );
}

let cached: BuildInfo | undefined;

/** Read once per process: the running code cannot change underneath it. */
export function getBuildInfo(): BuildInfo {
  cached ??= loadBuildInfo();
  return cached;
}

/** `bwsb v1.0.15 (commit abc1234, built 2026-12-02T18:00:00Z)` — for startup logs. */
export function describeBuildInfo(info: BuildInfo = getBuildInfo()): string {
  return `${info.application} v${info.version} (commit ${info.commit}, built ${info.buildDate})`;
}
