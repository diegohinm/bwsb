#!/usr/bin/env node
/**
 * The ONE switch for every YOLOPulse test command: RUN_TESTS in bwsb/.env.docker.
 * Running or importing this file IS the check; nothing else decides.
 *
 *   RUN_TESTS=false → prints "Tests skipped: RUN_TESTS=false" and exits 77
 *                     (skipped: neither a pass nor a failure, so no caller
 *                     can count it as passed; 77 is the Automake "skipped" code)
 *   anything else   → returns, and the tests run
 *
 * - .env.docker is read on every call, so an edit applies to the next test
 *   command: no restart, rebuild or reinstall. Only the RUN_TESTS line is
 *   parsed; nothing is loaded into process.env.
 * - A missing file, a missing RUN_TESTS, or a value other than true/false
 *   (case, quotes and a trailing `# comment` aside) leaves the tests ENABLED.
 * - GitHub Actions (GITHUB_ACTIONS=true) always runs them, whatever the file
 *   says; CI has no .env.docker anyway (`.env.*` is git-ignored).
 * - The file is the only source: a RUN_TESTS environment variable (compose's
 *   env_file puts one in the containers) is ignored. Inside a container the
 *   switch applies when bwsb's directory is mounted; without the file, tests run.
 *
 * Callers: bwsb `npm test` (package.json), scripts/run-integration-tests.mjs;
 * fwsb scripts/test-control-bridge.mjs (vitest, Playwright, node:test);
 * readiness-loop/tests/Invoke-ReadinessLoopTests.ps1.
 */
import { readFileSync } from 'node:fs'

const SKIPPED = 77

/** The last RUN_TESTS value in .env.docker, normalized; undefined when there is none. */
function runTestsSetting() {
  let text
  try {
    text = readFileSync(new URL('../.env.docker', import.meta.url), 'utf8')
  } catch {
    return undefined
  }
  let value
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?RUN_TESTS\s*=(.*)$/)
    if (match) {
      value = match[1].replace(/\s+#.*$/, '').trim().replace(/^(["'])(.*)\1$/, '$2').trim().toLowerCase()
    }
  }
  return value
}

const setting = runTestsSetting()

if (setting === 'false' && process.env.GITHUB_ACTIONS !== 'true') {
  console.log('Tests skipped: RUN_TESTS=false')
  process.exit(SKIPPED)
}
if (setting !== undefined && setting !== 'true' && setting !== 'false') {
  console.log('RUN_TESTS in bwsb/.env.docker is neither true nor false: tests run.')
}
