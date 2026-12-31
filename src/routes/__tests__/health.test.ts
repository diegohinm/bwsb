import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { readFile } from "node:fs/promises";

import cookieParser from "cookie-parser";
import express from "express";

import {
  createDatabaseCheck,
  createHealthProbeRouter,
  createReadinessHandler,
  healthRouter,
  type ReadinessDatabase,
  type ReadinessOptions,
} from "../health.routes.js";
import { createSchemaGateMiddleware } from "../../middleware/schemaGate.js";
import type { SchemaGateState } from "../../lib/schemaGate.js";

/**
 * The three health questions over a real HTTP server: /health (liveness, touches
 * nothing) and /health/ready (database), the latter with an injected check so no
 * test ever needs a database.
 */

async function listen(app: express.Express): Promise<{ server: Server; baseUrl: string }> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** An app serving ONLY the readiness handler built from `options`. */
async function readinessApp(options: ReadinessOptions) {
  const app = express();
  app.get("/health/ready", createReadinessHandler(options));
  return listen(app);
}

describe("GET /health", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.use(healthRouter);
    ({ server, baseUrl } = await listen(app));
  });

  after(() => close(server));

  it("answers 200 ok without touching the database", async () => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok");
    assert.equal(body.ok, true);
  });
});

describe("probes run before the session store and optionalAuth", () => {
  it("answers /health and /health/ready for a request with a session cookie without any session or auth lookup", async () => {
    let lookups = 0;
    const app = express();
    app.use(cookieParser());
    // Mounted the way server.ts mounts it: probes first...
    app.use(createHealthProbeRouter({ checkDatabase: async () => undefined }));
    // ...then stand-ins for sessionMiddleware and optionalAuth, each of which
    // would look the session up in Postgres.
    app.use((_req, _res, next) => {
      lookups += 1;
      next();
    });
    app.get("/api/other", (_req, res) => {
      res.json({ ok: true });
    });
    const { server, baseUrl } = await listen(app);
    const headers = { Cookie: "yt_session=some-session-token" };
    try {
      const live = await fetch(`${baseUrl}/health`, { headers });
      assert.equal(live.status, 200);
      assert.equal(((await live.json()) as { status: string }).status, "ok");
      const ready = await fetch(`${baseUrl}/health/ready`, { headers });
      assert.equal(ready.status, 200);
      assert.equal(lookups, 0, "a probe must not reach session/auth middleware");

      // Control: any other route does go through them.
      await fetch(`${baseUrl}/api/other`, { headers });
      assert.equal(lookups, 1);
    } finally {
      await close(server);
    }
  });

  it("the app (app.ts, built by server.ts) mounts healthProbeRouter before sessionMiddleware and optionalAuth", async () => {
    const source = await readFile(new URL("../../app.ts", import.meta.url), "utf8");
    const probes = source.indexOf("app.use(healthProbeRouter)");
    const session = source.indexOf("app.use(sessionMiddleware)");
    const auth = source.indexOf("app.use(optionalAuth)");
    assert.ok(probes > 0 && session > 0 && auth > 0, "expected mounts not found in app.ts");
    assert.ok(probes < session, "probes must be mounted before the session store");
    assert.ok(probes < auth, "probes must be mounted before optionalAuth");
  });
});

describe("GET /health/ready", () => {
  it("answers 200 ready when the database check resolves", async () => {
    const { server, baseUrl } = await readinessApp({ checkDatabase: async () => [{ "?column?": 1 }] });
    try {
      const response = await fetch(`${baseUrl}/health/ready`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      const body = (await response.json()) as {
        status: string;
        ok: boolean;
        checks: { database: { status: string; latencyMs: number; checkedAt: string } };
      };
      assert.equal(body.status, "ready");
      assert.equal(body.ok, true);
      assert.equal(body.checks.database.status, "ok");
      assert.equal(typeof body.checks.database.latencyMs, "number");
      assert.ok(!Number.isNaN(Date.parse(body.checks.database.checkedAt)));
    } finally {
      await close(server);
    }
  });

  it("answers 503 when the check fails, without leaking the driver's message", async () => {
    const originalError = console.error;
    console.error = () => {};
    const { server, baseUrl } = await readinessApp({
      checkDatabase: async () => {
        throw new Error("Can't reach database server at `db.secret-host.example:5432`");
      },
    });
    try {
      const response = await fetch(`${baseUrl}/health/ready`);
      assert.equal(response.status, 503);
      const text = await response.text();
      assert.doesNotMatch(text, /secret-host/);
      const body = JSON.parse(text) as { status: string; ok: boolean; checks: { database: { status: string } } };
      assert.equal(body.status, "unavailable");
      assert.equal(body.ok, false);
      assert.equal(body.checks.database.status, "error");
    } finally {
      console.error = originalError;
      await close(server);
    }
  });

  it("answers 503 when the check takes longer than timeoutMs", async () => {
    const originalError = console.error;
    console.error = () => {};
    const { server, baseUrl } = await readinessApp({
      checkDatabase: () => new Promise(() => {}), // never settles
      timeoutMs: 25,
    });
    try {
      const response = await fetch(`${baseUrl}/health/ready`);
      assert.equal(response.status, 503);
    } finally {
      console.error = originalError;
      await close(server);
    }
  });

  it("reuses one result for cacheMs, then checks again", async () => {
    let clock = 1_000;
    let calls = 0;
    const { server, baseUrl } = await readinessApp({
      checkDatabase: async () => {
        calls += 1;
      },
      cacheMs: 5_000,
      now: () => clock,
    });
    try {
      await fetch(`${baseUrl}/health/ready`);
      await fetch(`${baseUrl}/health/ready`);
      assert.equal(calls, 1, "second request within the window must not query again");

      clock += 5_000;
      await fetch(`${baseUrl}/health/ready`);
      assert.equal(calls, 2, "a request after the window must query again");
    } finally {
      await close(server);
    }
  });

  it("never starts a second query while a timed-out one still holds its connection", async () => {
    const originalError = console.error;
    console.error = () => {};
    let clock = 1_000;
    let calls = 0;
    let release: () => void = () => {};
    const { server, baseUrl } = await readinessApp({
      checkDatabase: () => {
        calls += 1;
        // The first query stalls (a hung pool connection) until released.
        return calls === 1 ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
      },
      timeoutMs: 25,
      cacheMs: 5_000,
      now: () => clock,
    });
    try {
      const first = await fetch(`${baseUrl}/health/ready`);
      assert.equal(first.status, 503, "the response is bounded by timeoutMs");

      // Probes keep arriving after every cache window while the query is stuck.
      for (let i = 0; i < 5; i += 1) {
        clock += 5_000;
        const probe = await fetch(`${baseUrl}/health/ready`);
        assert.equal(probe.status, 503);
      }
      assert.equal(calls, 1, "no probe may take another pool connection while the first query is unsettled");

      // The stalled query ends (statement_timeout / socket_timeout) and releases its connection.
      release();
      await new Promise((resolve) => setImmediate(resolve));
      clock += 5_000;
      const recovered = await fetch(`${baseUrl}/health/ready`);
      assert.equal(recovered.status, 200);
      assert.equal(calls, 2, "once released, the next probe checks again");
    } finally {
      console.error = originalError;
      await close(server);
    }
  });

  it("bounds the default query in the database: SET LOCAL statement_timeout, pool wait and transaction timeout", async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    let options: { maxWait: number; timeout: number } | undefined;
    const db: ReadinessDatabase = {
      async $transaction(fn, opts) {
        options = opts;
        return fn({
          async $queryRaw(query: TemplateStringsArray, ...values: unknown[]) {
            statements.push({ sql: query.join("?"), values });
            return [];
          },
        });
      },
    };

    await createDatabaseCheck(db, 3_000)();

    assert.deepEqual(options, { maxWait: 3_000, timeout: 3_000 });
    assert.equal(statements.length, 2);
    // Set first, inside the SAME transaction, and LOCAL (third argument true),
    // so Postgres cancels the SELECT itself and the setting dies with the transaction.
    assert.match(statements[0].sql, /set_config\('statement_timeout', \?, true\)/);
    assert.deepEqual(statements[0].values, ["3000"]);
    assert.match(statements[1].sql, /SELECT 1/);
  });

  it("a database-side cancellation is reported as not ready and frees the next check", async () => {
    const originalError = console.error;
    console.error = () => {};
    let clock = 1_000;
    let calls = 0;
    const { server, baseUrl } = await readinessApp({
      checkDatabase: async () => {
        calls += 1;
        if (calls === 1) throw new Error("canceling statement due to statement timeout");
      },
      cacheMs: 5_000,
      now: () => clock,
    });
    try {
      assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 503);
      clock += 5_000;
      assert.equal((await fetch(`${baseUrl}/health/ready`)).status, 200);
      assert.equal(calls, 2);
    } finally {
      console.error = originalError;
      await close(server);
    }
  });

  it("waits for the boot connection before starting its clock (a first probe is not a 503)", async () => {
    const originalError = console.error;
    console.error = () => {};
    // The boot connect takes longer than timeoutMs; the readiness query queues
    // behind it, the way Prisma queues a query behind a pending $connect.
    const connecting = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
    const waits = await readinessApp({ checkDatabase: () => boot, startup: () => boot, timeoutMs: 40 });
    const control = await readinessApp({ checkDatabase: connecting, timeoutMs: 40 });
    const boot = connecting();
    try {
      const [first, firstControl] = await Promise.all([
        fetch(`${waits.baseUrl}/health/ready`),
        fetch(`${control.baseUrl}/health/ready`),
      ]);
      assert.equal(first.status, 200, "the boot connection is waited for, not counted against timeoutMs");
      assert.equal(firstControl.status, 503, "control: without the boot wait the same probe times out");
    } finally {
      console.error = originalError;
      await Promise.all([close(waits.server), close(control.server)]);
    }
  });

  it("bounds the wait for the boot connection by startupWaitMs", async () => {
    let calls = 0;
    const started = Date.now();
    const { server, baseUrl } = await readinessApp({
      checkDatabase: async () => {
        calls += 1;
      },
      startup: () => new Promise(() => {}), // a boot connect that never settles
      startupWaitMs: 30,
      timeoutMs: 1_000,
    });
    try {
      const response = await fetch(`${baseUrl}/health/ready`);
      assert.equal(response.status, 200, "the check still runs once the wait is over");
      assert.equal(calls, 1);
      assert.ok(Date.now() - started < 1_000, "a stuck boot connect must not hold the probe");
    } finally {
      await close(server);
    }
  });

  it("shares the check in flight between concurrent requests", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { server, baseUrl } = await readinessApp({
      checkDatabase: async () => {
        calls += 1;
        await gate;
      },
    });
    try {
      const pending = [1, 2, 3].map(() => fetch(`${baseUrl}/health/ready`));
      // Let all three requests reach the handler before the check settles.
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      const responses = await Promise.all(pending);
      assert.deepEqual(responses.map((r) => r.status), [200, 200, 200]);
      assert.equal(calls, 1);
    } finally {
      await close(server);
    }
  });
});

describe("the schema gate on the probes (a deploy ahead of its database)", () => {
  const state = (status: SchemaGateState["status"]): (() => SchemaGateState) => () => ({
    status,
    since: new Date().toISOString(),
  });

  async function probeApp(status: SchemaGateState["status"]) {
    const app = express();
    app.use(createHealthProbeRouter({ checkDatabase: async () => undefined, schemaState: state(status) }));
    app.use(["/api", "/auth"], createSchemaGateMiddleware(state(status)));
    app.get("/api/arena/bets", (_req, res) => {
      res.json({ data: [] });
    });
    app.get("/version", (_req, res) => {
      res.json({ version: "x" });
    });
    return listen(app);
  }

  for (const status of ["verifying", "unreachable", "incompatible"] as const) {
    it(`/health answers 503 while the schema is ${status}; /health/live stays 200`, async () => {
      const { server, baseUrl } = await probeApp(status);
      try {
        const health = await fetch(`${baseUrl}/health`);
        assert.equal(health.status, 503);
        const body = (await health.json()) as { status: string; ok: boolean; schema: string };
        assert.equal(body.ok, false);
        assert.equal(body.schema, status);
        assert.equal(body.status, status === "incompatible" ? "schema_incompatible" : "starting");
        assert.match(health.headers.get("cache-control") ?? "", /no-store/);

        const live = await fetch(`${baseUrl}/health/live`);
        assert.equal(live.status, 200);
        assert.equal(((await live.json()) as { status: string }).status, "ok");

        // An unverified or incompatible schema can never produce a ready status.
        const ready = await fetch(`${baseUrl}/health/ready`);
        assert.equal(ready.status, 503);
        const readyBody = (await ready.json()) as { checks: { database: { status: string }; schema: { status: string } } };
        assert.equal(readyBody.checks.database.status, "ok");
        assert.equal(readyBody.checks.schema.status, status);
      } finally {
        await close(server);
      }
    });
  }

  it("a verified schema answers 200 on every probe", async () => {
    const { server, baseUrl } = await probeApp("compatible");
    try {
      assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
      assert.equal((await fetch(`${baseUrl}/health/live`)).status, 200);
      const ready = await fetch(`${baseUrl}/health/ready`);
      assert.equal(ready.status, 200);
      assert.equal(((await ready.json()) as { checks: { schema: { status: string } } }).checks.schema.status, "compatible");
      assert.equal((await fetch(`${baseUrl}/api/arena/bets`)).status, 200);
    } finally {
      await close(server);
    }
  });

  it("application routes answer 503 without reaching their handler while incompatible; /version still answers", async () => {
    const { server, baseUrl } = await probeApp("incompatible");
    try {
      const api = await fetch(`${baseUrl}/api/arena/bets`);
      assert.equal(api.status, 503);
      assert.equal(api.headers.get("retry-after"), "60");
      const body = (await api.json()) as { reason: string; message: string };
      assert.equal(body.reason, "schema_incompatible");
      assert.doesNotMatch(JSON.stringify(body), /migration|_prisma|market_data_coverage/, "no internal detail in public responses");
      assert.equal((await fetch(`${baseUrl}/version`)).status, 200);
    } finally {
      await close(server);
    }
  });

  it("only a definitive incompatibility blocks application routes", async () => {
    for (const status of ["off", "verifying", "unreachable"] as const) {
      const { server, baseUrl } = await probeApp(status);
      try {
        assert.equal((await fetch(`${baseUrl}/api/arena/bets`)).status, 200, status);
      } finally {
        await close(server);
      }
    }
  });

  it("server.ts starts the gate at boot, mounts its middleware before the routes and polls cache_versions only once verified", async () => {
    const source = await readFile(new URL("../../server.ts", import.meta.url), "utf8");
    const app = await readFile(new URL("../../app.ts", import.meta.url), "utf8");
    assert.match(source, /startSchemaGate\(\{[\s\S]*requireHistory: env\.NODE_ENV === "production"/);
    assert.match(source, /const app = createApp\(\);/, "server.ts serves the app app.ts builds");
    const gate = app.indexOf('app.use(["/api", "/auth"], schemaGateMiddleware)');
    const firstApi = app.indexOf('app.use("/api",');
    assert.ok(gate > 0 && firstApi > gate, "the gate middleware must precede every /api router");
    assert.match(source, /onSchemaCompatible\(\(\) => startCacheVersionPolling\(\)\)/);
    for (const text of [source, app]) assert.doesNotMatch(text, /migrate deploy|db:setup/, "booting never migrates");
  });
});
