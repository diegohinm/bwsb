import assert from "node:assert/strict";
import { describe, it, before, after, beforeEach } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";

import { personalRouter } from "../personal.routes.js";
import { personalRepository } from "../../repositories/personal.repository.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Resource ownership on the personal routes: user A can never read or change
 * user B's watchlist, alert rules or notifications.
 *
 * Two halves of one guarantee:
 *   1. ROUTES (over real HTTP, real router): every repository call is scoped by
 *      the SESSION user — never an id taken from the body, the path or the
 *      query. The repository is replaced by an in-memory store that, like the
 *      real one, only touches rows of the user id it is handed.
 *   2. REPOSITORY (source): the real queries filter mutations by that user id.
 *
 * The signed-in user is attached by a test middleware in place of a session
 * cookie (requireAuth reuses an existing req.user), so no database is needed.
 */

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const ALERT_OF_B = "bbbbbbbb-0000-4000-8000-000000000001";
const NOTE_OF_B = "bbbbbbbb-0000-4000-8000-000000000002";

interface Row { id: string; user_id: string; [key: string]: unknown }
let alerts: Row[];
let notifications: Row[];
let watchlist: Row[];
let idCounter = 0;

type Repo = typeof personalRepository;
const originals: Partial<Repo> = {};
const fake: Partial<Record<keyof Repo, unknown>> = {
  async watchlistItems(userId: string) {
    return watchlist.filter((r) => r.user_id === userId);
  },
  async addWatchlistItem(userId: string, ticker: string) {
    const row = { id: `w${++idCounter}`, user_id: userId, ticker: ticker.toUpperCase() };
    watchlist.push(row);
    return row;
  },
  async removeWatchlistItem(userId: string, ticker: string) {
    const doomed = watchlist.filter((r) => r.user_id === userId && r.ticker === ticker.toUpperCase());
    watchlist = watchlist.filter((r) => !doomed.includes(r));
    return doomed.map((r) => ({ id: r.id }));
  },
  async myAlerts(userId: string) {
    return alerts.filter((r) => r.user_id === userId);
  },
  async createAlert(rule: { user_id: string }) {
    const row = { ...rule, id: `a${++idCounter}` };
    alerts.push(row);
    return row;
  },
  async deleteAlert(userId: string, id: string) {
    const doomed = alerts.filter((r) => r.user_id === userId && r.id === id);
    alerts = alerts.filter((r) => !doomed.includes(r));
    return doomed.map((r) => ({ id: r.id }));
  },
  async notifications(userId: string) {
    return notifications.filter((r) => r.user_id === userId);
  },
  async markNotificationRead(userId: string, id: string) {
    const hit = notifications.filter((r) => r.user_id === userId && r.id === id);
    for (const r of hit) r.read_at = "now";
    return hit;
  },
};

let server: Server;
let baseUrl: string;

before(async () => {
  for (const key of Object.keys(fake) as Array<keyof Repo>) {
    (originals as Record<string, unknown>)[key] = personalRepository[key];
    (personalRepository as Record<string, unknown>)[key] = fake[key];
  }

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = req.header("x-test-user");
    if (id) {
      req.user = {
        id,
        email: `${id}@example.com`,
        displayName: null,
        emailVerifiedAt: null,
        emailVerified: false,
        avatarUrl: "",
        reddit: null,
      };
    }
    next();
  });
  app.use("/api", personalRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  Object.assign(personalRepository, originals);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  alerts = [
    { id: ALERT_OF_B, user_id: USER_B, alert_type: "price_above" },
    { id: "aaaaaaaa-0000-4000-8000-000000000001", user_id: USER_A, alert_type: "price_below" },
  ];
  notifications = [{ id: NOTE_OF_B, user_id: USER_B, read_at: null }];
  watchlist = [{ id: "wb", user_id: USER_B, ticker: "GME" }];
});

async function as(user: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-test-user": user },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    body: (await response.json()) as { data?: unknown; error?: string },
    cacheControl: response.headers.get("cache-control"),
  };
}

describe("ownership — reads return only the caller's rows", () => {
  it("lists only A's alert rules to A", async () => {
    const { status, body } = await as(USER_A, "GET", "/api/my-alerts");
    assert.equal(status, 200);
    const rows = body.data as Row[];
    assert.equal(rows.length, 1);
    assert.ok(rows.every((r) => r.user_id === USER_A));
  });

  it("shows A none of B's notifications or watchlist", async () => {
    assert.deepEqual((await as(USER_A, "GET", "/api/notifications")).body.data, []);
    assert.deepEqual((await as(USER_A, "GET", "/api/watchlist")).body.data, []);
  });

  it("marks personal responses uncacheable", async () => {
    const { cacheControl } = await as(USER_A, "GET", "/api/my-alerts");
    assert.equal(cacheControl, "no-store");
  });
});

describe("ownership — A cannot change B's rows", () => {
  it("cannot delete B's alert rule (404, and the rule survives)", async () => {
    const { status } = await as(USER_A, "DELETE", `/api/my-alerts/${ALERT_OF_B}`);
    assert.equal(status, 404);
    assert.ok(alerts.some((r) => r.id === ALERT_OF_B && r.user_id === USER_B));
  });

  it("cannot mark B's notification read", async () => {
    const { status } = await as(USER_A, "PATCH", `/api/notifications/${NOTE_OF_B}/read`);
    assert.equal(status, 404);
    assert.equal(notifications[0]?.read_at, null);
  });

  it("cannot remove a ticker from B's watchlist", async () => {
    const { status } = await as(USER_A, "DELETE", "/api/watchlist/GME");
    assert.equal(status, 404);
    assert.ok(watchlist.some((r) => r.user_id === USER_B && r.ticker === "GME"));
  });

  it("ignores a user id smuggled into the body: the rule belongs to the caller", async () => {
    const { status, body } = await as(USER_A, "POST", "/api/my-alerts", {
      alert_type: "price_above",
      user_id: USER_B,
      userId: USER_B,
    });
    assert.equal(status, 201);
    assert.equal((body.data as Row).user_id, USER_A);
    assert.equal(alerts.filter((r) => r.user_id === USER_B).length, 1, "B gained nothing");
  });

  it("still lets the owner act on their own row", async () => {
    assert.equal((await as(USER_B, "DELETE", `/api/my-alerts/${ALERT_OF_B}`)).status, 200);
    assert.equal((await as(USER_B, "PATCH", `/api/notifications/${NOTE_OF_B}/read`)).status, 200);
  });
});

describe("ownership — the real repository scopes mutations by user", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../repositories/personal.repository.ts", import.meta.url)),
    "utf8",
  );

  /** The body of one repository method, up to the next method. */
  function method(name: string): string {
    const start = source.indexOf(`async ${name}(`);
    assert.ok(start >= 0, `${name} not found`);
    const next = source.indexOf("\n  async ", start + 1);
    return source.slice(start, next < 0 ? undefined : next);
  }

  for (const name of ["deleteAlert", "markNotificationRead"]) {
    it(`${name} matches on BOTH the row id and the user id`, () => {
      assert.match(method(name), /where:\s*\{\s*id,\s*userId\s*\}/);
    });
  }

  it("removeWatchlistItem only looks inside the caller's watchlists", () => {
    assert.match(method("removeWatchlistItem"), /userWatchlists:\s*\{\s*userId\s*\}/);
  });

  for (const name of ["myAlerts", "notifications"]) {
    it(`${name} reads only the caller's rows`, () => {
      assert.match(method(name), /where:\s*\{\s*userId\s*\}/);
    });
  }
});
