import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";
import cors from "cors";

import { corsOptions, isAllowedOrigin } from "../cors.js";
import { env } from "../env.js";

/**
 * CORS over real HTTP with the exact options server.ts installs: the frontend
 * origin is allowed WITH credentials; every other origin gets no CORS headers
 * at all — in particular no Access-Control-Allow-Credentials.
 */

const ALLOWED = env.FRONTEND_ORIGIN.replace(/\/+$/, "");
const EVIL = "https://evil.example";

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(cors(corsOptions));
  app.get("/probe", (_req, res) => {
    res.json({ ok: true });
  });
  app.post("/probe", (_req, res) => {
    res.json({ ok: true });
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function preflight(origin: string) {
  return fetch(`${baseUrl}/probe`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });
}

describe("CORS — the configured frontend origin", () => {
  it("is allowed, with credentials, on a simple request", async () => {
    const response = await fetch(`${baseUrl}/probe`, { headers: { Origin: ALLOWED } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), ALLOWED);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    assert.match(response.headers.get("vary") ?? "", /Origin/i);
  });

  it("passes the preflight for a credentialed POST", async () => {
    const response = await preflight(ALLOWED);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), ALLOWED);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
    assert.match(response.headers.get("access-control-allow-methods") ?? "", /POST/);
  });
});

describe("CORS — rejection of any other origin", () => {
  for (const origin of [
    EVIL,
    `${ALLOWED}.evil.example`, // suffix trick
    ALLOWED.startsWith("https:") // same host, other scheme
      ? ALLOWED.replace(/^https:/, "http:")
      : ALLOWED.replace(/^http:/, "https:"),
    "null", // sandboxed iframe / file://
  ]) {
    it(`gives ${origin} no CORS headers and no credentials grant`, async () => {
      const response = await fetch(`${baseUrl}/probe`, { headers: { Origin: origin } });
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
    });

    it(`fails the preflight from ${origin}`, async () => {
      const response = await preflight(origin);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
      assert.equal(response.headers.get("access-control-allow-methods"), null);
    });
  }

  it("never uses a wildcard", async () => {
    const response = await fetch(`${baseUrl}/probe`, { headers: { Origin: EVIL } });
    assert.notEqual(response.headers.get("access-control-allow-origin"), "*");
  });

  it("serves a request without an Origin (curl, the worker) with no CORS headers", async () => {
    const response = await fetch(`${baseUrl}/probe`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  });
});

describe("isAllowedOrigin", () => {
  it("accepts the configured origin, tolerating a trailing slash and case", () => {
    assert.equal(isAllowedOrigin(ALLOWED), true);
    assert.equal(isAllowedOrigin(`${ALLOWED}/`), true);
    assert.equal(isAllowedOrigin(ALLOWED.toUpperCase()), true);
  });

  it("rejects missing, empty and foreign origins", () => {
    assert.equal(isAllowedOrigin(undefined), false);
    assert.equal(isAllowedOrigin(""), false);
    assert.equal(isAllowedOrigin(EVIL), false);
    assert.equal(isAllowedOrigin(`${ALLOWED}:1`), false);
  });
});
