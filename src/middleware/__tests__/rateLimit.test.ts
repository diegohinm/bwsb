import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";

import { rateLimit } from "../rateLimit.js";
import { authRouter } from "../../routes/auth.routes.js";
import { yoloArenaRouter } from "../../routes/yoloArena.routes.js";
import { resolveTrustProxy } from "../../config/trustProxy.js";

/**
 * The rate limiter over real HTTP, behind a proxy configured the way server.ts
 * configures production (`trust proxy` = 1 hop, never `true`):
 *
 *   - the (max+1)-th request in a window is a 429 with Retry-After;
 *   - each CLIENT gets its own bucket, so one noisy client does not throttle
 *     everyone behind the same proxy;
 *   - a client cannot mint fresh buckets by writing its own X-Forwarded-For;
 *   - the window resets.
 */

async function serve(app: express.Express): Promise<{ server: Server; baseUrl: string }> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe("rateLimit behind one trusted proxy hop", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.set("trust proxy", resolveTrustProxy(undefined, true));
    app.get("/limited", rateLimit({ windowMs: 60_000, max: 3, key: "t" }), (_req, res) => {
      res.json({ ok: true });
    });
    app.get("/short", rateLimit({ windowMs: 150, max: 1, key: "s" }), (_req, res) => {
      res.json({ ok: true });
    });
    ({ server, baseUrl } = await serve(app));
  });

  after(() => close(server));

  // What Render's proxy does: append the address it saw to whatever the client sent.
  const viaProxy = (clientIp: string, clientWritten?: string) => ({
    "X-Forwarded-For": clientWritten ? `${clientWritten}, ${clientIp}` : clientIp,
  });

  it("answers 429 with Retry-After once the window's budget is spent", async () => {
    for (let i = 0; i < 3; i++) {
      const ok = await fetch(`${baseUrl}/limited`, { headers: viaProxy("203.0.113.10") });
      assert.equal(ok.status, 200, `request ${i + 1}`);
    }
    const blocked = await fetch(`${baseUrl}/limited`, { headers: viaProxy("203.0.113.10") });
    assert.equal(blocked.status, 429);
    const retryAfter = Number(blocked.headers.get("retry-after"));
    assert.ok(retryAfter > 0 && retryAfter <= 60, `Retry-After ${retryAfter}`);
    assert.deepEqual(await blocked.json(), { error: "Too many requests. Please try again later." });
  });

  it("keeps a separate bucket per real client behind the proxy", async () => {
    const other = await fetch(`${baseUrl}/limited`, { headers: viaProxy("198.51.100.7") });
    assert.equal(other.status, 200);
  });

  it("ignores client-written X-Forwarded-For entries (no spoofed fresh buckets)", async () => {
    // 203.0.113.10 is already over budget; claiming other addresses does not help.
    for (const forged of ["1.1.1.1", "8.8.8.8", "10.0.0.1, 9.9.9.9"]) {
      const response = await fetch(`${baseUrl}/limited`, { headers: viaProxy("203.0.113.10", forged) });
      assert.equal(response.status, 429, `forged ${forged}`);
    }
  });

  it("lets the client back in when the window ends", async () => {
    assert.equal((await fetch(`${baseUrl}/short`, { headers: viaProxy("192.0.2.1") })).status, 200);
    assert.equal((await fetch(`${baseUrl}/short`, { headers: viaProxy("192.0.2.1") })).status, 429);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await fetch(`${baseUrl}/short`, { headers: viaProxy("192.0.2.1") })).status, 200);
  });
});

describe("rate-limited auth endpoints", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/auth", authRouter);
    ({ server, baseUrl } = await serve(app));
  });

  after(() => close(server));

  it("POST /auth/password-reset/complete is throttled per IP (429 after 20 attempts)", async () => {
    // An empty token is rejected with 400 before any database work, so only the
    // limiter decides when the answer becomes 429.
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const response = await fetch(`${baseUrl}/auth/password-reset/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "", password: "x" }),
      });
      statuses.push(response.status);
    }
    assert.deepEqual(statuses.slice(0, 20), Array(20).fill(400));
    assert.equal(statuses[20], 429);
  });

  it("POST /auth/email/set-password shares that token budget", async () => {
    const response = await fetch(`${baseUrl}/auth/email/set-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "", password: "x" }),
    });
    assert.equal(response.status, 429);
  });
});

async function statuses(url: string, count: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push((await fetch(url)).status);
  return out;
}

describe("rate-limited OAuth login endpoints", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    // A stand-in for express-session: these routes only read/write a couple of
    // keys and call save(). Requests carry no state/code, so no provider call
    // is ever made — the callbacks redirect with invalid_state (or answer 503
    // when the provider is not configured).
    app.use((req, _res, next) => {
      (req as unknown as { session: object }).session = {
        save: (cb: (err?: unknown) => void) => cb(),
      };
      next();
    });
    app.use("/auth", authRouter);
    ({ server, baseUrl } = await serve(app));
  });

  after(() => close(server));

  it("allows real sign-in attempts, then answers 429 once the shared budget (30 / 15 min) is spent", async () => {
    const routes = ["/auth/reddit", "/auth/reddit/callback", "/auth/google", "/auth/google/callback"];
    const seen: number[] = [];
    for (let i = 0; i < 30; i++) {
      const response = await fetch(`${baseUrl}${routes[i % routes.length]}`, { redirect: "manual" });
      seen.push(response.status);
    }
    // Every start + callback pair within budget reaches its handler.
    for (const status of seen) assert.ok(status === 302 || status === 503, `status ${status}`);

    for (const route of routes) {
      const blocked = await fetch(`${baseUrl}${route}`, { redirect: "manual" });
      assert.equal(blocked.status, 429, route);
      assert.ok(Number(blocked.headers.get("retry-after")) > 0, `${route} Retry-After`);
    }
  });
});

describe("rate-limited public Arena queries", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const app = express();
    app.use("/api", yoloArenaRouter);
    ({ server, baseUrl } = await serve(app));
  });

  after(() => close(server));

  // mine=1 without a session is answered 401 before any query runs, so the
  // test needs no database and only the limiter decides when it becomes 429.
  it("GET /api/arena/bets?feed=1 answers 429 after 120 requests a minute", async () => {
    const seen = await statuses(`${baseUrl}/api/arena/bets?feed=1&mine=1`, 121);
    assert.deepEqual(seen.slice(0, 120), Array(120).fill(401));
    assert.equal(seen[120], 429);
  });

  it("GET /api/arena/tournaments/:id/standings answers 429 after 120 requests a minute", async () => {
    const seen = await statuses(`${baseUrl}/api/arena/tournaments/some-id/standings?mine=1`, 121);
    assert.deepEqual(seen.slice(0, 120), Array(120).fill(401));
    assert.equal(seen[120], 429);
    const blocked = await fetch(`${baseUrl}/api/arena/tournaments/some-id/standings?mine=1`);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  });
});

describe("resolveTrustProxy", () => {
  it("trusts exactly one hop in production by default", () => {
    assert.equal(resolveTrustProxy(undefined, true), 1);
  });

  it("trusts nothing locally by default", () => {
    assert.equal(resolveTrustProxy(undefined, false), false);
  });

  it("honours an explicit hop count, and 0 disables trust", () => {
    assert.equal(resolveTrustProxy(2, true), 2);
    assert.equal(resolveTrustProxy(0, true), false);
    assert.equal(resolveTrustProxy(1, false), 1);
  });

  it("never returns `true` (trust every hop = spoofable client IP)", () => {
    for (const hops of [undefined, 0, 1, 2, 10]) {
      for (const production of [true, false]) {
        assert.notEqual(resolveTrustProxy(hops, production), true);
      }
    }
  });
});
