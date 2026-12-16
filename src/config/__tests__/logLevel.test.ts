import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_LOG_LEVELS, LOG_LEVELS, defaultLogLevel, logLevelSchema } from "../logLevel.js";

/**
 * LOG_LEVEL validation: accepted spellings, the per-NODE_ENV default, and — in
 * a real child process — that an invalid value stops startup and that a valid
 * value (or the default) reaches the process logger.
 */

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

describe("logLevelSchema", () => {
  it("accepts every pino level and silent", () => {
    for (const level of LOG_LEVELS) {
      assert.equal(logLevelSchema.parse(level), level);
    }
  });

  it("ignores case and surrounding whitespace", () => {
    assert.equal(logLevelSchema.parse("  WARN "), "warn");
    assert.equal(logLevelSchema.parse("Debug"), "debug");
  });

  it("treats unset or blank as 'not set', so the NODE_ENV default applies", () => {
    assert.equal(logLevelSchema.parse(undefined), undefined);
    assert.equal(logLevelSchema.parse(""), undefined);
    assert.equal(logLevelSchema.parse("   "), undefined);
  });

  it("defaults per NODE_ENV: info in production, debug in development, warn in test", () => {
    assert.equal(defaultLogLevel("production"), "info");
    assert.equal(defaultLogLevel("development"), "debug");
    assert.equal(defaultLogLevel("test"), "warn");
    // Every default is itself a valid level.
    for (const level of Object.values(DEFAULT_LOG_LEVELS)) {
      assert.ok((LOG_LEVELS as readonly string[]).includes(level), level);
    }
  });

  it("rejects anything that is not a level", () => {
    for (const bad of ["verbose", "information", "warning", "5", "all"]) {
      assert.equal(logLevelSchema.safeParse(bad).success, false, bad);
    }
  });
});

/**
 * Run a module snippet in a fresh process with ONLY the given variables (plus
 * what Node needs to start). DOTENV_CONFIG_PATH points nowhere so a
 * developer's .env is never loaded into the child.
 */
function runWithEnv(code: string, vars: Record<string, string>) {
  const passthrough: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) passthrough[key] = value;
  }
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", code],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...passthrough,
        DOTENV_CONFIG_PATH: join(REPO_ROOT, "does-not-exist.env"),
        ...vars,
      },
    },
  );
}

describe("LOG_LEVEL at process startup", () => {
  it("refuses to start with an invalid LOG_LEVEL, naming the variable", () => {
    const run = runWithEnv(`await import("./src/config/env.ts"); console.log("STARTED");`, {
      LOG_LEVEL: "verbose",
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /LOG_LEVEL/);
    assert.doesNotMatch(run.stdout, /STARTED/);
  });

  it("applies a valid LOG_LEVEL to the process logger", () => {
    const run = runWithEnv(
      `const { logger } = await import("./src/lib/logger.ts");
       logger.info("info-line-should-be-filtered");
       logger.warn("warn-line-should-appear");`,
      { LOG_LEVEL: " WARN " },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stdout, /info-line-should-be-filtered/);
    const warn = run.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.msg === "warn-line-should-appear");
    assert.ok(warn, `warn line missing from stdout: ${run.stdout}`);
    assert.equal(warn.level, "warn");
  });

  /** Log one line per level in a child process; return the levels that were written. */
  function levelsWritten(vars: Record<string, string>): string[] {
    const run = runWithEnv(
      `const { env } = await import("./src/config/env.ts");
       const { logger } = await import("./src/lib/logger.ts");
       for (const level of ["trace", "debug", "info", "warn"]) logger[level]("probe-" + level);
       if (logger.level !== env.LOG_LEVEL) throw new Error("logger ignores env.LOG_LEVEL");`,
      vars,
    );
    assert.equal(run.status, 0, run.stderr);
    return run.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => String(entry.msg).startsWith("probe-"))
      .map((entry) => String(entry.level));
  }

  it("uses info by default in production (no debug detail in deployed logs)", () => {
    const levels = levelsWritten({
      NODE_ENV: "production",
      // Production validates these at import; dummy values, nothing connects.
      DATABASE_URL: "postgresql://127.0.0.1:1/none",
      SUPABASE_URL: "http://127.0.0.1:1",
      SUPABASE_SERVICE_ROLE_KEY: "not-a-real-key",
      APP_SESSION_SECRET: "not-a-real-session-secret-for-tests",
    });
    assert.deepEqual(levels, ["info", "warn"]);
  });

  it("uses debug by default in development and warn by default in test", () => {
    assert.deepEqual(levelsWritten({ NODE_ENV: "development" }), ["debug", "info", "warn"]);
    assert.deepEqual(levelsWritten({ NODE_ENV: "test", LOG_LEVEL: "  " }), ["warn"]);
  });

  it("lets an explicit LOG_LEVEL override the NODE_ENV default", () => {
    const levels = levelsWritten({
      NODE_ENV: "production",
      LOG_LEVEL: "trace",
      DATABASE_URL: "postgresql://127.0.0.1:1/none",
      SUPABASE_URL: "http://127.0.0.1:1",
      SUPABASE_SERVICE_ROLE_KEY: "not-a-real-key",
      APP_SESSION_SECRET: "not-a-real-session-secret-for-tests",
    });
    assert.deepEqual(levels, ["trace", "debug", "info", "warn"]);
  });
});
