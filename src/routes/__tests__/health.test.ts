import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";

import { createReadinessHandler, healthRouter, type ReadinessOptions } from "../health.routes.js";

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
