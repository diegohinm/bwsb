// FIRST: refuses unless TEST_DATABASE=true and the test project is configured.
import "./requireTestDatabase.js";

import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import cookieParser from "cookie-parser";
import express from "express";

import { disconnectPrisma } from "../lib/prisma.js";
import { optionalAuth } from "../middleware/optionalAuth.js";
import { personalRouter } from "../routes/personal.routes.js";
import { createSession } from "../services/auth/session.service.js";
import { CI_USER_003, createFixtureUser, removeFixtureAccount } from "./fixtures.js";

/**
 * PAPER TRADING, THROUGH THE REAL ROUTER, AGAINST THE TEST DATABASE.
 *
 * The Portfolio page's whole loop: first visit opens a $100,000 virtual
 * account, a buy spends cash and opens a position, a second buy averages the
 * cost, a sell closes it and returns the proceeds, every trade lands in the
 * history, and a bad order changes nothing. Cash and cost basis are exact;
 * market values are only checked for consistency (equity = cash + positions),
 * because they are marked to whatever snapshot the test project holds.
 *
 * RDDT is one of the seeded reference tickers (seed.test.ts) — the position
 * and trade tables reference `tickers`, so an invented symbol would be refused.
 *
 * Writes only rows owned by the fixture user; they cascade when it is removed.
 */

const STARTING_CASH = 100_000;
const TICKER = "RDDT";

let server: Server | undefined;
let baseUrl = "";
let session = "";

type Portfolio = {
  account: { starting_cash: number | string; cash_balance: number | string; equity_value: number | string };
  positions: {
    ticker: string;
    instrument: string;
    quantity: number | string;
    avg_cost: number | string;
    market_value: number | string;
  }[];
  trades: { ticker: string; side: string; quantity: number | string; price: number | string; notional_value: number | string }[];
  note: string;
};

async function call<T>(method: "GET" | "POST", path: string, body?: unknown, cookie = session) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = `yt_session=${cookie}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { data: T; error?: string } };
}

async function portfolio(): Promise<Portfolio> {
  const res = await call<Portfolio>("GET", "/api/portfolio");
  assert.equal(res.status, 200);
  return res.body.data;
}

function trade(side: "buy" | "sell", quantity: number, price: number) {
  return call<unknown>("POST", "/api/portfolio/virtual-trades", {
    ticker: TICKER.toLowerCase(),
    side,
    instrument: "stock",
    quantity,
    price,
  });
}

/** pg numerics arrive as strings; the page formats them through Number(). */
const n = (v: number | string) => Number(v);

before(async () => {
  await removeFixtureAccount(CI_USER_003.email); // a leftover from a crashed run — ours, by exact address
  await createFixtureUser(CI_USER_003);
  session = await createSession(CI_USER_003.id);

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(optionalAuth);
  app.use("/api", personalRouter);
  const listening = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  server = listening;
  baseUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
});

after(async () => {
  // `server` is unset when before() failed (e.g. the database was unreachable):
  // cleanup must not throw over the error that explains the failure.
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  try {
    await removeFixtureAccount(CI_USER_003.email);
  } finally {
    await disconnectPrisma();
  }
});

describe("virtual portfolio", () => {
  it("is private: no session, no portfolio", async () => {
    const res = await call<unknown>("GET", "/api/portfolio", undefined, "");
    assert.equal(res.status, 401);
  });

  it("opens a $100,000 account with nothing in it on first visit", async () => {
    const p = await portfolio();
    assert.equal(n(p.account.starting_cash), STARTING_CASH);
    assert.equal(n(p.account.cash_balance), STARTING_CASH);
    assert.equal(n(p.account.equity_value), STARTING_CASH);
    assert.deepEqual(p.positions, []);
    assert.deepEqual(p.trades, []);
    assert.match(p.note, /No real money/);
  });

  it("a buy spends cash, opens the position and records the trade", async () => {
    const res = await trade("buy", 10, 50);
    assert.equal(res.status, 201);

    const p = await portfolio();
    assert.equal(n(p.account.cash_balance), STARTING_CASH - 500);
    assert.equal(p.positions.length, 1);
    assert.equal(p.positions[0].ticker, TICKER, "the ticker is stored upper-case");
    assert.equal(n(p.positions[0].quantity), 10);
    assert.equal(n(p.positions[0].avg_cost), 50);
    assert.equal(p.trades.length, 1);
    assert.equal(n(p.trades[0].notional_value), 500);
    assert.equal(
      n(p.account.equity_value),
      n(p.account.cash_balance) + n(p.positions[0].market_value),
      "equity is cash plus the marked positions",
    );
  });

  it("a second buy averages the cost basis", async () => {
    assert.equal((await trade("buy", 10, 70)).status, 201);
    const p = await portfolio();
    assert.equal(n(p.account.cash_balance), STARTING_CASH - 500 - 700);
    assert.equal(n(p.positions[0].quantity), 20);
    assert.equal(n(p.positions[0].avg_cost), 60);
  });

  it("a bad order is refused and changes nothing", async () => {
    const res = await trade("buy", 5, 0);
    assert.equal(res.status, 400);
    assert.match(String(res.body.error), /positive price/);
    const p = await portfolio();
    assert.equal(n(p.account.cash_balance), STARTING_CASH - 1200);
    assert.equal(p.trades.length, 2);
  });

  it("selling the whole position closes it and returns the proceeds", async () => {
    assert.equal((await trade("sell", 20, 65)).status, 201);
    const p = await portfolio();
    assert.deepEqual(p.positions, []);
    assert.equal(n(p.account.cash_balance), STARTING_CASH - 1200 + 1300);
    assert.equal(n(p.account.equity_value), STARTING_CASH + 100, "a closed book is worth exactly its cash");
    assert.deepEqual(
      p.trades.map((t) => t.side).sort(),
      ["buy", "buy", "sell"],
      "every trade stays in the history",
    );
  });
});
