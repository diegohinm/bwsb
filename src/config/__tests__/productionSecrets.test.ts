import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Secret handling at startup, in a real child process (env.ts validates at
 * import and exits on failure):
 *
 *   - a production API refuses to start without its own APP_SESSION_SECRET —
 *     the dev fallback is in the source code, so it is public;
 *   - the worker, which serves no sessions, is not forced to carry one;
 *   - the failure names the variable and never prints a value.
 *
 * The connection settings get syntactically valid dummies: nothing connects.
 */

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SESSION_SECRET = "a-real-production-session-secret-for-tests-0123456789";

function startEnv(vars: Record<string, string>) {
  const passthrough: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) passthrough[key] = value;
  }
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", `await import("./src/config/env.ts"); console.log("STARTED");`],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...passthrough,
        // Never load a developer's .env into the child.
        DOTENV_CONFIG_PATH: join(REPO_ROOT, "does-not-exist.env"),
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://user@127.0.0.1:1/never",
        SUPABASE_URL: "https://example.invalid",
        SUPABASE_SERVICE_ROLE_KEY: "dummy-service-role-key-value",
        ...vars,
      },
    },
  );
}

describe("APP_SESSION_SECRET in production", () => {
  it("refuses to start the API without one, naming the variable", () => {
    const run = startEnv({ SERVICE_ROLE: "api" });
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, /APP_SESSION_SECRET/);
    assert.doesNotMatch(run.stdout, /STARTED/);
  });

  it("refuses the public development default", () => {
    const run = startEnv({
      SERVICE_ROLE: "all",
      APP_SESSION_SECRET: "dev-only-insecure-session-secret-change-me",
    });
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, /APP_SESSION_SECRET/);
    assert.doesNotMatch(run.stderr, /dev-only-insecure/, "the value is never printed");
  });

  it("starts with a real secret, and never prints it", () => {
    const run = startEnv({ SERVICE_ROLE: "api", APP_SESSION_SECRET: SESSION_SECRET });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /STARTED/);
    assert.doesNotMatch(run.stdout + run.stderr, new RegExp(SESSION_SECRET));
  });

  it("does not demand one from the worker, which serves no sessions", () => {
    const run = startEnv({ SERVICE_ROLE: "worker" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /STARTED/);
  });
});

describe("TRUST_PROXY_HOPS", () => {
  it("refuses a value that is not a small hop count, naming the variable", () => {
    for (const bad of ["true", "-1", "1.5", "99"]) {
      const run = startEnv({ SERVICE_ROLE: "worker", TRUST_PROXY_HOPS: bad });
      assert.equal(run.status, 1, `${bad}: ${run.stdout}`);
      assert.match(run.stderr, /TRUST_PROXY_HOPS/);
    }
  });
});
