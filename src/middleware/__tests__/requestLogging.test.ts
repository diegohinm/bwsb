import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";

import express from "express";

import { asyncHandler } from "../../lib/response.js";
import {
  createLogger,
  installConsoleBridge,
  logger,
  useLoggerForTests,
} from "../../lib/logger.js";
import { errorHandler } from "../errorHandler.js";
import { notFound } from "../notFound.js";
import {
  UNMATCHED_ROUTE,
  isHealthProbe,
  requestLogging,
  resolveRequestId,
} from "../requestLogging.js";

/**
 * Request correlation end to end, over a real HTTP server: every line written
 * while a request is handled — route code, console.* via the bridge, the error
 * handler, the access line — carries the same requestId, which is also the
 * X-Request-Id response header. And none of them contains a header, cookie,
 * query string, body or path parameter.
 */

type Line = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const raw: string[] = [];
const lines = (): Line[] => raw.map((chunk) => JSON.parse(chunk) as Line);
const linesFor = (requestId: string | null) => lines().filter((l) => l.requestId === requestId);

let server: Server;
let baseUrl: string;
/** What the stand-in /health/ready answers (200 ready, 503 not ready). */
let readinessStatus = 200;
const restore: Array<() => void> = [];

before(async () => {
  const testLogger = createLogger({
    level: "trace",
    base: { service: "yolopulse-bwsb", role: "api", environment: "test" },
    destination: { write: (chunk: string) => void raw.push(chunk) },
  });
  restore.push(useLoggerForTests(testLogger));
  restore.push(installConsoleBridge());

  const api = express.Router();
  api.get("/arena/banbets/user/:handle", (req, res) => {
    logger.info({ step: "handler" }, "loading profile");
    console.log("[legacy] plain console line");
    res.json({ ok: true, length: req.params.handle.length });
  });
  api.get(
    "/slow/:ms",
    asyncHandler(async (req, res) => {
      await new Promise((resolve) => setTimeout(resolve, Number(req.params.ms)));
      logger.info({ ms: Number(req.params.ms) }, "slow done");
      res.json({ ok: true });
    }),
  );
  api.get(
    "/boom",
    asyncHandler(async () => {
      await Promise.resolve();
      throw new Error("query failed for postgres://app:dbpass@db.internal:5432/x password=hunter2");
    }),
  );
  // A synchronous throw: Express routes it to the app-level errorHandler,
  // after it has already left the /api router.
  api.get("/boom-sync/:id", () => {
    throw new Error("render failed token=tok-sync");
  });
  api.post("/login", express.json(), (_req, res) => {
    res.status(401).json({ error: "Invalid credentials" });
  });

  const app = express();
  app.use(requestLogging({ logger: testLogger }));
  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.get("/health/ready", (_req, res) => {
    res.status(readinessStatus).json({ ready: readinessStatus === 200 });
  });
  app.get("/health/metrics", (_req, res) => {
    res.json({ uptimeSeconds: 1 });
  });
  app.use("/api", api);
  app.use(notFound);
  app.use(errorHandler);

  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  while (restore.length > 0) restore.pop()!();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  raw.length = 0;
});

/** The access line is written on 'finish', which can trail the client's read. */
async function waitForCompletion(requestId: string | null): Promise<Line> {
  for (let i = 0; i < 50; i++) {
    const done = linesFor(requestId).find(
      (l) => l.msg === "request completed" || l.msg === "request failed",
    );
    if (done) return done;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no completion line for ${requestId}: ${raw.join("")}`);
}

describe("request IDs", () => {
  it("generates a UUID when the client sends none and returns it as X-Request-Id", async () => {
    const res = await fetch(`${baseUrl}/api/slow/1`);
    const id = res.headers.get("x-request-id");
    assert.match(String(id), UUID);
    const done = await waitForCompletion(id);
    assert.equal(done.requestId, id);
  });

  it("keeps a well-formed upstream X-Request-Id", async () => {
    const res = await fetch(`${baseUrl}/api/slow/1`, {
      headers: { "X-Request-Id": "edge-7f3a_01:b.c" },
    });
    assert.equal(res.headers.get("x-request-id"), "edge-7f3a_01:b.c");
    await waitForCompletion("edge-7f3a_01:b.c");
  });

  it("replaces an unsafe or oversized upstream X-Request-Id", async () => {
    for (const unsafe of ["has spaces", '"quoted"', "<script>", "a".repeat(129), "x;y"]) {
      const res = await fetch(`${baseUrl}/api/slow/1`, { headers: { "X-Request-Id": unsafe } });
      const id = res.headers.get("x-request-id");
      assert.match(String(id), UUID, `kept unsafe id ${unsafe}`);
      await waitForCompletion(id);
      assert.ok(!raw.join("").includes(unsafe), `logged unsafe id ${unsafe}`);
    }
  });

  it("validates ids without trusting non-strings", () => {
    assert.match(resolveRequestId(["a", "b"]), UUID);
    assert.match(resolveRequestId(undefined), UUID);
    assert.equal(resolveRequestId("abc-123"), "abc-123");
  });
});

describe("correlation", () => {
  it("stamps the request id on handler, console and access lines", async () => {
    const res = await fetch(`${baseUrl}/api/arena/banbets/user/SomeRedditor`);
    const id = res.headers.get("x-request-id");
    const done = await waitForCompletion(id);

    const mine = linesFor(id);
    assert.ok(mine.some((l) => l.msg === "loading profile" && l.step === "handler"));
    assert.ok(mine.some((l) => l.msg === "[legacy] plain console line"));
    assert.equal(done.level, "info");
    assert.equal(done.method, "GET");
    assert.equal(done.route, "/api/arena/banbets/user/:handle");
    assert.equal(done.statusCode, 200);
    assert.equal(typeof done.durationMs, "number");
    for (const line of mine) {
      assert.equal(line.service, "yolopulse-bwsb");
      assert.equal(line.role, "api");
      assert.equal(line.environment, "test");
      assert.ok(line.time);
    }
  });

  it("keeps concurrent requests apart", async () => {
    const [slow, fast] = await Promise.all([
      fetch(`${baseUrl}/api/slow/40`),
      fetch(`${baseUrl}/api/slow/1`),
    ]);
    const slowId = slow.headers.get("x-request-id");
    const fastId = fast.headers.get("x-request-id");
    assert.notEqual(slowId, fastId);
    await waitForCompletion(slowId);
    await waitForCompletion(fastId);
    assert.equal(linesFor(slowId).find((l) => l.msg === "slow done")?.ms, 40);
    assert.equal(linesFor(fastId).find((l) => l.msg === "slow done")?.ms, 1);
  });

  it("logs an async route error once, correlated and redacted, with a generic response", async () => {
    const res = await fetch(`${baseUrl}/api/boom`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "Internal server error" });
    const id = res.headers.get("x-request-id");
    const done = await waitForCompletion(id);

    const errors = linesFor(id).filter((l) => l.msg === "unhandled request error");
    assert.equal(errors.length, 1);
    const [error] = errors;
    assert.equal(error.level, "error");
    assert.equal(error.method, "GET");
    assert.equal(error.route, "/api/boom");
    const err = error.err as Record<string, unknown>;
    assert.match(String(err.message), /query failed/);
    assert.match(String(err.stack), /query failed/);

    assert.equal(done.level, "error");
    assert.equal(done.statusCode, 500);
    assert.equal(done.route, "/api/boom");
    assert.equal("err" in done, false, "the stack is logged once, not on the access line");

    const out = raw.join("");
    assert.ok(!out.includes("hunter2"));
    assert.ok(!out.includes("dbpass"));
  });

  it("logs errors reaching the error handler with the full route pattern", async () => {
    const res = await fetch(`${baseUrl}/api/boom-sync/SomeRedditor`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "Internal server error" });
    const id = res.headers.get("x-request-id");
    const done = await waitForCompletion(id);

    const errors = linesFor(id).filter((l) => l.msg === "unhandled request error");
    assert.equal(errors.length, 1);
    // Express has already left the /api router here; the prefix is recovered.
    assert.equal(errors[0].route, "/api/boom-sync/:id");
    assert.equal(done.route, "/api/boom-sync/:id");
    assert.match(String((errors[0].err as Record<string, unknown>).message), /render failed/);

    const out = raw.join("");
    assert.ok(!out.includes("tok-sync"));
    assert.ok(!out.includes("SomeRedditor"));
  });

  it("logs client errors at warn", async () => {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "victim@example.com", password: "body-secret" }),
    });
    assert.equal(res.status, 401);
    const done = await waitForCompletion(res.headers.get("x-request-id"));
    assert.equal(done.level, "warn");
    assert.equal(done.route, "/api/login");
    const out = raw.join("");
    assert.ok(!out.includes("victim@example.com"), "request body logged");
    assert.ok(!out.includes("body-secret"), "request body logged");
  });
});

describe("what is never logged", () => {
  it("omits headers, cookies, query strings and path parameters", async () => {
    const res = await fetch(
      `${baseUrl}/api/arena/banbets/user/SomeRedditor?code=oauth-code-1&email=person%40example.com&token=q-token`,
      {
        headers: {
          Cookie: "yt_session=cookie-value-1; connect.sid=sid-value-1",
          Authorization: "Bearer auth-header-1",
          "x-admin-secret": "admin-header-1",
          "x-worker-secret": "worker-header-1",
          "User-Agent": "agent-string-1",
        },
      },
    );
    await waitForCompletion(res.headers.get("x-request-id"));
    const out = raw.join("");
    for (const value of [
      "SomeRedditor",
      "oauth-code-1",
      "person",
      "q-token",
      "cookie-value-1",
      "sid-value-1",
      "auth-header-1",
      "admin-header-1",
      "worker-header-1",
      "agent-string-1",
      "127.0.0.1",
    ]) {
      assert.ok(!out.includes(value), `logged ${value}: ${out}`);
    }
  });

  it("labels unmatched paths without their query string", async () => {
    const res = await fetch(`${baseUrl}/no/such/route?token=t-404&state=s-404`);
    assert.equal(res.status, 404);
    const done = await waitForCompletion(res.headers.get("x-request-id"));
    assert.equal(done.route, UNMATCHED_ROUTE);
    assert.equal(done.path, "/no/such/route");
    assert.equal(done.level, "warn");
    assert.ok(!raw.join("").includes("t-404"));
    assert.ok(!raw.join("").includes("s-404"));
  });

  it("does not log the liveness probe, but still tags it with a request id", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get("x-request-id")), UUID);
    const head = await fetch(`${baseUrl}/health`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.match(String(head.headers.get("x-request-id")), UUID);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(raw.length, 0, raw.join(""));
  });

  it("does not log the readiness probe either, ready or not", async () => {
    try {
      for (const status of [200, 503]) {
        readinessStatus = status;
        for (const path of ["/health/ready", "/health/ready/", "/health/ready?probe=render"]) {
          for (const method of ["GET", "HEAD"]) {
            const res = await fetch(`${baseUrl}${path}`, { method });
            assert.equal(res.status, status, `${method} ${path}`);
            assert.match(String(res.headers.get("x-request-id")), UUID);
          }
        }
      }
    } finally {
      readinessStatus = 200;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(raw.length, 0, raw.join(""));
  });

  it("still logs /health/metrics, which is an operator endpoint and not a probe", async () => {
    const res = await fetch(`${baseUrl}/health/metrics`);
    const done = await waitForCompletion(res.headers.get("x-request-id"));
    assert.equal(done.route, "/health/metrics");
    assert.equal(done.statusCode, 200);
  });

  it("treats only GET/HEAD on the exact probe paths as probes", () => {
    assert.equal(isHealthProbe({ method: "GET", url: "/health" }), true);
    assert.equal(isHealthProbe({ method: "HEAD", url: "/health/ready?x=1" }), true);
    assert.equal(isHealthProbe({ method: "GET", url: "/health/" }), true);
    assert.equal(isHealthProbe({ method: "POST", url: "/health" }), false);
    assert.equal(isHealthProbe({ method: "GET", url: "/health/metrics" }), false);
    assert.equal(isHealthProbe({ method: "GET", url: "/healthz" }), false);
    assert.equal(isHealthProbe({ method: "GET", url: "/api/health" }), false);
    assert.equal(isHealthProbe({ method: "GET", url: "/" }), false);
  });
});
