import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import cors from "cors";
import express from "express";
import helmet from "helmet";

import { corsOptions } from "../../config/cors.js";
import { env } from "../../config/env.js";
import { optionalAuth } from "../../middleware/optionalAuth.js";
import { createVersionRouter } from "../version.routes.js";

/**
 * GET /version over a real HTTP server, behind the SAME helmet + CORS stack
 * server.ts installs (corsOptions is the object server.ts passes to cors()).
 */

const BUILD = {
  application: "bwsb",
  version: "1.0.15",
  commit: "abc1234",
  buildDate: "2026-12-02T18:00:00Z",
};

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(helmet());
  app.use(cors(corsOptions));
  app.use(optionalAuth);
  // Extra fields in the build info must not leak through the endpoint.
  app.use(createVersionRouter(() => ({ ...BUILD, secret: "do-not-serve" }) as typeof BUILD));
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("GET /version", () => {
  it("answers 200 with exactly application, version, commit and buildDate — no auth needed", async () => {
    const response = await fetch(`${baseUrl}/version`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await response.json(), BUILD);
  });

  it("forbids caching, so a deploy is visible immediately", async () => {
    const response = await fetch(`${baseUrl}/version`);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.match(response.headers.get("cache-control") ?? "", /no-cache/);
    assert.equal(response.headers.get("pragma"), "no-cache");
    assert.equal(response.headers.get("expires"), "0");
  });

  it("is readable cross-origin by the configured frontend origin", async () => {
    const response = await fetch(`${baseUrl}/version`, { headers: { Origin: env.FRONTEND_ORIGIN } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), env.FRONTEND_ORIGIN);
    assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  });

  it("serves the real build info by default (a dev build under tsx)", async () => {
    const app = express();
    app.use(createVersionRouter());
    const local = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const port = (local.address() as AddressInfo).port;
      const body = (await (await fetch(`http://127.0.0.1:${port}/version`)).json()) as Record<string, string>;
      assert.equal(body.application, "bwsb");
      assert.match(body.version, /^\d+\.\d+\.\d+/);
      assert.deepEqual(Object.keys(body).sort(), ["application", "buildDate", "commit", "version"]);
    } finally {
      await new Promise<void>((resolve) => local.close(() => resolve()));
    }
  });
});
