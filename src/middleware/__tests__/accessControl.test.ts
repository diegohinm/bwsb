import assert from "node:assert/strict";
import { describe, it, before, after, afterEach } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";

import { alertsRouter } from "../../routes/alerts.routes.js";
import { backtestsRouter } from "../../routes/backtests.routes.js";
import { productRouter } from "../../routes/product.routes.js";
import { personalRouter } from "../../routes/personal.routes.js";
import { meAccountRouter } from "../../routes/meAccount.routes.js";
import {
  adminRedditVerificationRouter,
  redditVerificationRouter,
} from "../../routes/redditVerification.routes.js";
import { yoloArenaRouter } from "../../routes/yoloArena.routes.js";
import { healthRouter } from "../../routes/health.routes.js";
import { pulseRouter } from "../../routes/pulse.routes.js";
import type { AuthUser } from "../../services/auth/session.service.js";
import { requireAdmin } from "../requireAdmin.js";
import {
  __setInternalAccessConfigForTests,
  isInternalAccessAllowed,
} from "../requireInternalOrAdmin.js";

type RouteLayer = {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ name: string; handle: express.RequestHandler }>;
  };
};

/**
 * Who may call what — over real HTTP, through the REAL routers, mounted the
 * way server.ts mounts them.
 *
 * Every request here is anonymous or carries only an admin header: no session
 * cookie is ever sent, so requireAuth answers 401 before any database lookup
 * and the suite needs no database. The admin guard reads ADMIN_SECRET at call
 * time, so each case sets (or removes) it explicitly — a developer's .env must
 * not decide the outcome.
 */

const ADMIN = "test-admin-secret-0123456789abcdef";
const savedAdminSecret = process.env.ADMIN_SECRET;

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(healthRouter);
  app.use("/api", alertsRouter);
  app.use("/api", backtestsRouter);
  app.use("/api", productRouter);
  app.use("/api", redditVerificationRouter);
  app.use("/admin", adminRedditVerificationRouter);
  app.use("/api", yoloArenaRouter);
  app.use("/api", personalRouter);
  app.use("/api", meAccountRouter);
  // A stand-in for an admin-only handler, so a PASSING guard is observable
  // without reaching a repository.
  app.get("/admin-probe", requireAdmin, (_req, res) => {
    res.json({ ok: true });
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (savedAdminSecret === undefined) delete process.env.ADMIN_SECRET;
  else process.env.ADMIN_SECRET = savedAdminSecret;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  delete process.env.ADMIN_SECRET;
});

async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    headers: response.headers,
  };
}

describe("401 — personal routes refuse anonymous callers", () => {
  const personal: Array<[string, string]> = [
    ["GET", "/api/me"],
    ["GET", "/api/account"],
    ["GET", "/api/watchlist"],
    ["POST", "/api/watchlist"],
    ["DELETE", "/api/watchlist/AAPL"],
    ["GET", "/api/my-alerts"],
    ["POST", "/api/my-alerts"],
    ["DELETE", "/api/my-alerts/00000000-0000-0000-0000-000000000001"],
    ["GET", "/api/notifications"],
    ["PATCH", "/api/notifications/00000000-0000-0000-0000-000000000001/read"],
    ["GET", "/api/portfolio"],
    ["GET", "/api/portfolio/virtual-trades"],
    ["POST", "/api/portfolio/virtual-trades"],
    ["GET", "/api/competition"],
    ["POST", "/api/competition/join"],
    ["GET", "/api/me/portfolio/summary"],
    ["GET", "/api/me/account-status"],
    ["PATCH", "/api/me/profile"],
    ["POST", "/api/me/avatar"],
    ["DELETE", "/api/me/avatar"],
    ["POST", "/api/me/change-password"],
    ["GET", "/api/reddit-verification/status"],
    ["POST", "/api/reddit-verification/start"],
    ["POST", "/api/arena/bets"],
    ["POST", "/api/arena/bets/preview"],
  ];

  for (const [method, path] of personal) {
    it(`${method} ${path} → 401`, async () => {
      const { status, body } = await call(method, path, {}, method === "GET" ? undefined : {});
      assert.equal(status, 401);
      assert.equal(body.error, "Authentication required");
    });
  }
});

describe("401 — expensive or state-changing endpoints need a session", () => {
  it("POST /api/backtests/run refuses an anonymous run", async () => {
    const { status } = await call("POST", "/api/backtests/run", {}, { hold_days: 7 });
    assert.equal(status, 401);
  });

  it("POST /api/alerts/generate refuses an anonymous engine run", async () => {
    const { status } = await call("POST", "/api/alerts/generate", {}, {});
    assert.equal(status, 401);
  });
});

describe("403 — admin endpoints fail closed", () => {
  const adminOnly: Array<[string, string, unknown?]> = [
    ["GET", "/api/webhooks"],
    ["POST", "/api/webhooks", { target_url: "https://attacker.example/hook" }],
    ["DELETE", "/api/webhooks/00000000-0000-0000-0000-000000000001"],
    ["POST", "/api/alert-rules", { rule_type: "price_above" }],
    ["GET", "/admin/reddit-verifications"],
  ];

  for (const [method, path, body] of adminOnly) {
    it(`${method} ${path} → 403 without the header`, async () => {
      process.env.ADMIN_SECRET = ADMIN;
      const { status, body: response } = await call(method, path, {}, body);
      assert.equal(status, 403);
      assert.equal(response.error, "Forbidden");
    });

    it(`${method} ${path} → 403 with a wrong header`, async () => {
      process.env.ADMIN_SECRET = ADMIN;
      const { status } = await call(method, path, { "x-admin-secret": `${ADMIN}x` }, body);
      assert.equal(status, 403);
    });

    it(`${method} ${path} → 403 when ADMIN_SECRET is not configured, whatever is sent`, async () => {
      delete process.env.ADMIN_SECRET;
      for (const header of ["", "undefined", ADMIN]) {
        const { status } = await call(method, path, header ? { "x-admin-secret": header } : {}, body);
        assert.equal(status, 403, `header ${JSON.stringify(header)}`);
      }
    });
  }

  it("lets the correct secret through", async () => {
    process.env.ADMIN_SECRET = ADMIN;
    const { status, body } = await call("GET", "/admin-probe", { "x-admin-secret": ADMIN });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
  });

  it("refuses a prefix of the secret and a blank configured secret", async () => {
    process.env.ADMIN_SECRET = ADMIN;
    assert.equal((await call("GET", "/admin-probe", { "x-admin-secret": ADMIN.slice(0, -1) })).status, 403);
    process.env.ADMIN_SECRET = "   ";
    assert.equal((await call("GET", "/admin-probe", { "x-admin-secret": "   " })).status, 403);
  });
});

describe("internal endpoints in production", () => {
  // /health/metrics and the Reddit diagnostics sit behind requireInternalOrAdmin.
  // Its decision is exercised here with a production-like environment.
  const production = { openByEnvironment: false, isAdmin: (email?: string | null) => email === "ops@example.com" };

  it("is closed with nothing configured", () => {
    assert.equal(isInternalAccessAllowed({ ...production }), false);
    assert.equal(isInternalAccessAllowed({ ...production, providedSecret: "anything" }), false);
  });

  it("opens for the exact admin secret only", () => {
    assert.equal(isInternalAccessAllowed({ ...production, adminSecret: ADMIN, providedSecret: ADMIN }), true);
    assert.equal(
      isInternalAccessAllowed({ ...production, adminSecret: ADMIN, providedSecret: ADMIN.slice(1) }),
      false,
    );
  });

  it("opens for an allowlisted signed-in admin, not for another user", () => {
    assert.equal(isInternalAccessAllowed({ ...production, userEmail: "ops@example.com" }), true);
    assert.equal(isInternalAccessAllowed({ ...production, userEmail: "user@example.com" }), false);
  });

  it("guards /api/ingestion/status with requireInternalOrAdmin", () => {
    const layer = (pulseRouter.stack as unknown as RouteLayer[]).find(
      (l) => l.route?.path === "/ingestion/status",
    );
    assert.ok(layer?.route, "/ingestion/status route not found");
    assert.ok(
      layer.route.stack.some((s) => s.name === "requireInternalOrAdmin"),
      "/ingestion/status must be behind requireInternalOrAdmin",
    );
  });

  it("guards /health/metrics with requireInternalOrAdmin; /health stays public", async () => {
    const layer = (healthRouter.stack as Array<{ route?: { path: string; stack: Array<{ name: string }> } }>)
      .find((l) => l.route?.path === "/health/metrics");
    assert.ok(layer?.route, "/health/metrics route not found");
    assert.ok(
      layer.route.stack.some((s) => s.name === "requireInternalOrAdmin"),
      "/health/metrics must be behind requireInternalOrAdmin",
    );
    const { status } = await call("GET", "/health");
    assert.equal(status, 200);
  });
});

describe("GET /api/ingestion/status over HTTP, production rules", () => {
  // The REAL pulseRouter, with requireInternalOrAdmin switched to production
  // rules (closed environment, a configured secret, a one-entry allowlist).
  // A stand-in for optionalAuth attaches the signed-in user named by a test
  // header, so the ADMIN_EMAILS path is exercised without a session store.
  //
  // A refused call stops at the guard, so it needs no database. An admitted
  // call is observed on a probe that runs the route's own middleware chain
  // (everything except the database-reading handler) and then answers 200.
  const ADMIN_EMAIL = "ops@example.com";
  let statusServer: Server;
  let statusUrl: string;

  before(async () => {
    __setInternalAccessConfigForTests({
      openByEnvironment: false,
      adminSecret: ADMIN,
      isAdmin: (email) => email === ADMIN_EMAIL,
    });

    const layer = (pulseRouter.stack as unknown as RouteLayer[]).find(
      (l) => l.route?.path === "/ingestion/status" && l.route.methods.get,
    );
    assert.ok(layer?.route, "/ingestion/status route not found");
    const guards = layer.route.stack.slice(0, -1).map((s) => s.handle);
    assert.ok(guards.length > 0, "/ingestion/status has no guard in front of its handler");

    const app = express();
    app.use((req, _res, next) => {
      const email = req.header("x-test-user-email");
      if (email) req.user = { id: "test-user", email } as unknown as AuthUser;
      next();
    });
    app.use("/api", pulseRouter);
    app.get("/ingestion-status-probe", ...guards, (_req, res) => {
      res.json({ ok: true });
    });
    await new Promise<void>((resolve) => {
      statusServer = app.listen(0, "127.0.0.1", resolve);
    });
    statusUrl = `http://127.0.0.1:${(statusServer.address() as AddressInfo).port}`;
  });

  after(async () => {
    __setInternalAccessConfigForTests(undefined);
    await new Promise<void>((resolve) => statusServer.close(() => resolve()));
  });

  async function get(path: string, headers: Record<string, string> = {}) {
    const response = await fetch(`${statusUrl}${path}`, { headers });
    const text = await response.text();
    return { status: response.status, text };
  }

  const refused: Array<[string, Record<string, string>]> = [
    ["an anonymous caller", {}],
    ["a wrong admin secret", { "x-admin-secret": `${ADMIN}x` }],
    ["a prefix of the admin secret", { "x-admin-secret": ADMIN.slice(0, -1) }],
    ["a signed-in non-admin user", { "x-test-user-email": "trader@example.com" }],
  ];

  for (const [who, headers] of refused) {
    it(`refuses ${who} with 403 and no diagnostics`, async () => {
      const { status, text } = await get("/api/ingestion/status", headers);
      assert.equal(status, 403);
      assert.deepEqual(JSON.parse(text), { error: "Forbidden" });
      for (const leak of ["worker", "jobs", "errorMessage", "configuredSocialProvider"]) {
        assert.ok(!text.includes(leak), `403 body must not carry "${leak}"`);
      }
    });
  }

  it("admits the exact admin secret", async () => {
    const { status, text } = await get("/ingestion-status-probe", { "x-admin-secret": ADMIN });
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(text), { ok: true });
  });

  it("admits a signed-in ADMIN_EMAILS user", async () => {
    const { status } = await get("/ingestion-status-probe", { "x-test-user-email": ADMIN_EMAIL });
    assert.equal(status, 200);
  });

  it("refuses the same callers on the probe, so the probe really runs the guard", async () => {
    for (const [, headers] of refused) {
      assert.equal((await get("/ingestion-status-probe", headers)).status, 403);
    }
  });

  it("leaves the public pulse metadata open", async () => {
    const { status } = await get("/api/pulse/meta");
    assert.equal(status, 200);
  });
});
