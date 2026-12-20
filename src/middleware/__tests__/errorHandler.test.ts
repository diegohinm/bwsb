import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import express from "express";

import { errorHandler } from "../errorHandler.js";

/**
 * What a client gets back when a request goes wrong, over real HTTP with the
 * same body parser server.ts mounts (`express.json()`, default 100 kB limit).
 *
 * A malformed or oversized body is the client's mistake and must say so with
 * a 4xx; a fault in our code is a 500 that never echoes its message. Both use
 * the `{ error }` envelope the frontend's apiFetch reads.
 */

let server: Server;
let baseUrl = "";

before(async () => {
  const app = express();
  app.use(express.json());
  app.post("/echo", (req, res) => {
    res.json({ data: req.body });
  });
  app.get("/boom", () => {
    throw new Error("query failed for postgres://app:dbpass@db.internal:5432/x");
  });
  app.get("/flagged", () => {
    // A 4xx-looking error that was NOT marked safe to expose stays a 500.
    throw Object.assign(new Error("internal detail"), { status: 404 });
  });
  // The shapes a dashboard read throws when the API process cannot reach
  // Postgres. Their messages name the host; none may reach the client.
  app.get("/db/init", () => {
    throw Object.assign(
      new Error("Can't reach database server at `db.internal.example:5432`"),
      { name: "PrismaClientInitializationError", errorCode: "P1001", clientVersion: "6.19.3" },
    );
  });
  app.get("/db/pool", () => {
    throw Object.assign(
      new Error("Timed out fetching a new connection from the connection pool (db.internal.example)"),
      { name: "PrismaClientKnownRequestError", code: "P2024", clientVersion: "6.19.3" },
    );
  });
  app.get("/db/dns", () => {
    throw Object.assign(new Error("getaddrinfo ENOTFOUND db.internal.example"), { code: "ENOTFOUND" });
  });
  app.get("/db/wrapped", () => {
    throw new Error("session lookup failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED" }),
    });
  });
  app.get("/db/query-bug", () => {
    // A query error is a bug, not an outage: it stays a 500.
    throw Object.assign(new Error("relation \"nope\" does not exist (db.internal.example)"), {
      name: "PrismaClientKnownRequestError", code: "P2010", clientVersion: "6.19.3",
    });
  });
  app.use(errorHandler);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function post(body: string) {
  const res = await fetch(`${baseUrl}/echo`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("errorHandler", () => {
  it("answers 400, not 500, for a malformed JSON body — without echoing it", async () => {
    const res = await post('{"email": "a@b.c", password: hunter2');
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "Malformed request body" });
  });

  it("answers 413 for a body over the parser's limit", async () => {
    const res = await post(JSON.stringify({ blob: "x".repeat(200 * 1024) }));
    assert.equal(res.status, 413);
    assert.deepEqual(res.body, { error: "Request body too large" });
  });

  it("still parses a valid body", async () => {
    const res = await post('{"ok":true}');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { data: { ok: true } });
  });

  it("keeps a thrown error a generic 500 that leaks nothing", async () => {
    for (const path of ["/boom", "/flagged"]) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 500, path);
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { error: "Internal server error" });
      assert.doesNotMatch(text, /dbpass|postgres|internal detail/);
    }
  });

  it("answers 503 DATABASE_UNAVAILABLE for an unreachable database — never a plausible body", async () => {
    for (const path of ["/db/init", "/db/pool", "/db/dns", "/db/wrapped"]) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 503, path);
      assert.equal(res.headers.get("retry-after"), "30", path);
      const text = await res.text();
      assert.deepEqual(JSON.parse(text), { error: "Database unavailable", code: "DATABASE_UNAVAILABLE" }, path);
      assert.doesNotMatch(text, /internal\.example|10\.0\.0\.5|5432/, path);
    }
  });

  it("keeps a query error a 500: only connectivity is reported as an outage", async () => {
    const res = await fetch(`${baseUrl}/db/query-bug`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "Internal server error" });
  });
});
