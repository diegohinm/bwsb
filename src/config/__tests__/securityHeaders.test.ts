import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";
import helmet from "helmet";

import { helmetOptions } from "../securityHeaders.js";
import { noStore } from "../../middleware/noStore.js";
import { errorHandler } from "../../middleware/errorHandler.js";

/**
 * The response headers server.ts installs (helmet with helmetOptions), plus
 * the two response-level guarantees that sit beside them: personal/auth
 * responses are never cacheable, and an unhandled error never reaches the
 * client — no stack, no message, no secret inside the message.
 */

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(helmet(helmetOptions));
  app.get("/json", (_req, res) => {
    res.json({ ok: true });
  });
  app.get("/private", noStore, (_req, res) => {
    res.json({ mine: true });
  });
  app.get("/boom", () => {
    throw new Error("connect failed: postgresql://app:hunter2-db-password@db.internal:5432/app");
  });
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("security headers for a JSON API", () => {
  it("forbids loading or framing anything from a response", async () => {
    const csp = (await fetch(`${baseUrl}/json`)).headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.doesNotMatch(csp, /'unsafe-inline'|'unsafe-eval'/);
  });

  it("keeps helmet's protective defaults", async () => {
    const headers = (await fetch(`${baseUrl}/json`)).headers;
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("x-frame-options"), "SAMEORIGIN");
    assert.match(headers.get("strict-transport-security") ?? "", /max-age=\d+/);
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.equal(headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(headers.get("x-powered-by"), null, "the framework is not advertised");
  });

  it("marks personal responses no-store", async () => {
    assert.equal((await fetch(`${baseUrl}/private`)).headers.get("cache-control"), "no-store");
  });
});

describe("error responses", () => {
  it("answer 500 with a generic body — no message, stack or secret", async () => {
    const response = await fetch(`${baseUrl}/boom`);
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { error: "Internal server error" });
    assert.doesNotMatch(text, /hunter2|postgresql|stack|Error:/);
  });
});
