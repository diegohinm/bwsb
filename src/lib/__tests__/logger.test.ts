import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import type { LogLevel } from "../../config/logLevel.js";
import {
  REDACTED,
  TRUNCATED,
  createLogger,
  installConsoleBridge,
  redactText,
  serializeError,
  useLoggerForTests,
  withLogContext,
} from "../logger.js";

/**
 * The log line contract: one JSON object per line with level/time/service/
 * role/environment, level filtering, and no secrets or PII in any of the three
 * places they can enter (structured fields, errors, free text).
 */

type Line = Record<string, unknown>;

const BASE = { service: "yolopulse-bwsb", role: "worker", environment: "test" };

function capture(level: LogLevel = "trace") {
  const raw: string[] = [];
  const logger = createLogger({
    level,
    base: BASE,
    destination: { write: (chunk: string) => void raw.push(chunk) },
  });
  return {
    logger,
    raw,
    lines: (): Line[] => raw.map((chunk) => JSON.parse(chunk) as Line),
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("log format", () => {
  it("writes one JSON object per line with the process fields", () => {
    const { logger, raw, lines } = capture();
    logger.info({ jobName: "x" }, "hello");

    assert.equal(raw.length, 1);
    assert.ok(raw[0].endsWith("\n"), "newline-delimited");
    assert.equal(raw[0].trim().split("\n").length, 1, "exactly one line");
    const [line] = lines();
    assert.equal(line.level, "info", "level is a label, not a number");
    assert.match(String(line.time), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(line.service, "yolopulse-bwsb");
    assert.equal(line.role, "worker");
    assert.equal(line.environment, "test");
    assert.equal(line.msg, "hello");
    assert.equal(line.jobName, "x");
  });

  it("stamps service, role, environment, version and commit by default", () => {
    const raw: string[] = [];
    // Level pinned so the ambient NODE_ENV/LOG_LEVEL default cannot filter the line.
    const logger = createLogger({
      level: "trace",
      destination: { write: (c: string) => void raw.push(c) },
    });
    logger.info("defaults");
    const line = JSON.parse(raw[0]) as Line;
    for (const key of ["service", "role", "environment", "version", "commit", "time", "level"]) {
      assert.ok(key in line, `missing ${key}`);
    }
    assert.equal(line.service, "yolopulse-bwsb");
  });
});

describe("level filtering", () => {
  it("drops lines below the configured level", () => {
    const { logger, lines } = capture("warn");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    assert.deepEqual(lines().map((l) => l.level), ["warn", "error"]);
  });

  it("writes nothing when silent", () => {
    const { logger, raw } = capture("silent");
    logger.fatal("f");
    logger.error("e");
    assert.equal(raw.length, 0);
  });

  it("includes debug and trace when asked for", () => {
    const { logger, lines } = capture("trace");
    logger.trace("t");
    logger.debug("d");
    assert.deepEqual(lines().map((l) => l.level), ["trace", "debug"]);
  });
});

describe("redaction", () => {
  it("censors sensitive fields at the top level and one level down", () => {
    const { logger, raw } = capture();
    logger.info(
      {
        password: "hunter2",
        token: "tok-top",
        email: "trader@example.com",
        authorization: "Bearer abc",
        headers: { cookie: "yt_session=s3ss10n" },
        user: { email: "nested@example.com", apiKey: "k-123", accessToken: "at-1" },
        reddit: { clientSecret: "cs-1" },
        "set-cookie": "yt_session=s3ss10n",
        harmless: "kept",
      },
      "fields",
    );
    const out = raw.join("");
    for (const secret of [
      "hunter2",
      "tok-top",
      "trader@example.com",
      "Bearer abc",
      "s3ss10n",
      "nested@example.com",
      "k-123",
      "at-1",
      "cs-1",
    ]) {
      assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    }
    assert.ok(out.includes(REDACTED));
    assert.ok(out.includes('"harmless":"kept"'));
  });

  it("censors secrets and e-mail addresses in message text", () => {
    const { logger, raw } = capture();
    logger.error(
      "connect postgresql://postgres.ref:Sup3rS3cret@aws-0.pooler.supabase.com:6543/postgres " +
        "with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.c2lnbmF0dXJlLXZhbHVl " +
        "api_key=AKIA123 password=pw1 x-admin-secret: adm1n " +
        "callback /auth/google/callback?code=oauth-code&state=oauth-state for someone@example.com",
    );
    const out = raw.join("");
    for (const secret of [
      "Sup3rS3cret",
      "eyJhbGciOiJIUzI1NiJ9",
      "AKIA123",
      "pw1",
      "adm1n",
      "oauth-code",
      "oauth-state",
      "someone@example.com",
    ]) {
      assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    }
    // Enough context survives to be useful.
    assert.ok(out.includes("aws-0.pooler.supabase.com"));
    assert.ok(out.includes("/auth/google/callback"));
  });

  it("leaves ordinary text alone", () => {
    const text = "refreshMarketQuotes: success in 120ms session=regular tokensExpired=3 status=ok";
    assert.equal(redactText(text), text);
  });

  it("serializes errors through a whitelist, redacting message and stack", () => {
    const err = Object.assign(new Error("upstream said token=abc123"), {
      code: "E_UPSTREAM",
      status: 502,
      config: { headers: { Authorization: "Bearer leaked-header" } },
      response: { data: "user@example.com" },
      cause: new Error("socket password=pw2"),
    });
    const { logger, raw, lines } = capture();
    logger.error({ err }, "provider failed");

    const out = raw.join("");
    for (const secret of ["abc123", "leaked-header", "user@example.com", "pw2"]) {
      assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    }
    const serialized = lines()[0].err as Record<string, unknown>;
    assert.equal(serialized.type, "Error");
    assert.equal(serialized.code, "E_UPSTREAM");
    assert.equal(serialized.status, 502);
    assert.match(String(serialized.message), /token=\[REDACTED\]/);
    assert.match(String(serialized.stack), /^Error: upstream said/);
    assert.equal("config" in serialized, false);
    assert.equal("response" in serialized, false);
    assert.match(String((serialized.cause as Record<string, unknown>).message), /password=\[REDACTED\]/);
  });

  it("serializes non-Error throwables as redacted text", () => {
    assert.deepEqual(serializeError("failed token=abc"), { message: `failed token=${REDACTED}` });
  });

  it("redacts secrets in field VALUES under innocent key names", () => {
    const { logger, raw, lines } = capture();
    logger.info(
      {
        target: "postgresql://postgres.ref:ConnPw1@aws-0.pooler.supabase.com:6543/postgres",
        upstream: new URL("postgres://app:UrlPw2@db.internal:5432/x"),
        detail: ["retry with api_key=ListKey3", { note: "Bearer DeepBearer4" }],
        callback: "/auth/google/callback?code=QueryCode5&state=QueryState6",
      },
      "values",
    );
    const out = raw.join("");
    for (const secret of ["ConnPw1", "UrlPw2", "ListKey3", "DeepBearer4", "QueryCode5", "QueryState6"]) {
      assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    }
    const [line] = lines();
    assert.match(String(line.target), /aws-0\.pooler\.supabase\.com/, "host kept for debugging");
  });

  it("censors credential-named keys at any depth and in any spelling", () => {
    const { logger, raw, lines } = capture();
    logger.warn(
      {
        provider: {
          request: {
            params: { client_secret: "Deep1", refresh_token: "Deep2" },
            meta: { "x-api-key": "Deep3", serviceRoleKey: "Deep4", "Set-Cookie": "Deep5" },
          },
        },
        tokensExpired: 3,
        maxTokens: 5,
      },
      "nested",
    );
    const out = raw.join("");
    for (const secret of ["Deep1", "Deep2", "Deep3", "Deep4", "Deep5"]) {
      assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    }
    const [line] = lines();
    assert.equal(line.tokensExpired, 3, "counters are not credentials");
    assert.equal(line.maxTokens, 5);
  });

  it("never writes request bodies or a request's query object", () => {
    const { logger, raw } = capture();
    logger.info(
      {
        body: { email: "body1@example.com", password: "BodyPw1" },
        req: { body: { note: "BodyNote2" }, query: { code: "QueryObj3" } },
        response: { body: "RespBody4" },
      },
      "bodies",
    );
    const out = raw.join("");
    for (const secret of ["body1@example.com", "BodyPw1", "BodyNote2", "QueryObj3", "RespBody4"]) {
      assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
    }
  });

  it("serializes an Error nested in any field through the whitelist", () => {
    const { logger, raw, lines } = capture();
    const inner = Object.assign(new Error("inner failed"), {
      config: { headers: { Authorization: "Bearer NestedHeader1" } },
    });
    logger.error({ context: { cause: inner } }, "nested error");
    assert.ok(!raw.join("").includes("NestedHeader1"), raw.join(""));
    const cause = (lines()[0].context as Record<string, Record<string, unknown>>).cause;
    assert.equal(cause.message, "inner failed");
    assert.equal(cause.type, "Error");
  });

  it("redacts the message pino takes from a logged error", () => {
    const { logger, raw, lines } = capture();
    logger.error(new Error("login failed password=ErrMsgPw1"));
    logger.error({ err: new Error("refresh failed token=ErrMsgTok2") });
    assert.ok(!raw.join("").includes("ErrMsgPw1"), raw.join(""));
    assert.ok(!raw.join("").includes("ErrMsgTok2"), raw.join(""));
    assert.equal(lines()[0].msg, `login failed password=${REDACTED}`);
  });

  it("truncates nesting it will not inspect instead of writing it unchecked", () => {
    const { logger, raw } = capture();
    logger.info({ a: { b: { c: { d: { e: { f: { g: { h: "TooDeep1" } } } } } } } }, "deep");
    assert.ok(!raw.join("").includes("TooDeep1"), raw.join(""));
    assert.ok(raw.join("").includes(TRUNCATED));
  });
});

describe("correlation context", () => {
  it("stamps the active context on every line, across awaits", async () => {
    const { logger, lines } = capture();
    await withLogContext({ jobName: "syncWsbBanbets", jobRunId: "run-1" }, async () => {
      logger.info("before await");
      await new Promise((resolve) => setTimeout(resolve, 5));
      logger.info("after await");
    });
    logger.info("outside");

    const [before, after, outside] = lines();
    assert.equal(before.jobRunId, "run-1");
    assert.equal(after.jobRunId, "run-1");
    assert.equal(after.jobName, "syncWsbBanbets");
    assert.equal(outside.jobRunId, undefined);
  });

  it("keeps concurrent contexts apart", async () => {
    const { logger, lines } = capture();
    const work = (id: string, delay: number) =>
      withLogContext({ requestId: id }, async () => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        logger.info(`done ${id}`);
      });
    await Promise.all([work("a", 15), work("b", 1)]);
    for (const line of lines()) {
      assert.equal(line.msg, `done ${String(line.requestId)}`);
    }
  });

  it("does not duplicate a key given both explicitly and by context", () => {
    const { logger, raw } = capture();
    withLogContext({ requestId: "r-1" }, () => logger.info({ requestId: "r-1" }, "once"));
    assert.equal(raw[0].split('"requestId"').length - 1, 1);
  });
});

describe("console bridge", () => {
  it("turns console calls into redacted, correlated JSON lines", () => {
    const { logger, lines } = capture();
    cleanups.push(useLoggerForTests(logger));
    cleanups.push(installConsoleBridge());

    withLogContext({ jobName: "j", jobRunId: "run-9" }, () => {
      console.log("[worker] fetched %d rows token=%s", 5, "tok-9");
      console.warn("careful");
      console.error("[worker] failed:", new Error("boom password=pw9"));
    });

    const [info, warn, error] = lines();
    assert.equal(info.level, "info");
    assert.equal(info.msg, `[worker] fetched 5 rows token=${REDACTED}`);
    assert.equal(info.jobRunId, "run-9");
    assert.equal(warn.level, "warn");
    assert.equal(error.level, "error");
    assert.equal(error.msg, "[worker] failed:");
    assert.match(String((error.err as Record<string, unknown>).message), /password=\[REDACTED\]/);
    assert.ok(!JSON.stringify(lines()).includes("pw9"));
  });

  it("keeps the level of Prisma's tagged console.log output", () => {
    const { logger, lines } = capture();
    cleanups.push(useLoggerForTests(logger));
    cleanups.push(installConsoleBridge());

    // Exactly how @prisma/client emits `log: ["error", "warn"]` to stdout.
    console.log("prisma:error", "Can't reach database server at `db:5432`");
    console.log("prisma:warn", "connection pool timeout");
    console.log("prisma:info", "Starting a postgresql pool");

    assert.deepEqual(lines().map((l) => l.level), ["error", "warn", "info"]);
  });

  it("is idempotent and fully reversible", () => {
    const original = console.log;
    const uninstall = installConsoleBridge();
    assert.equal(installConsoleBridge(), uninstall, "second install is a no-op");
    assert.notEqual(console.log, original);
    uninstall();
    assert.equal(console.log, original);
  });
});
