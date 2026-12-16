import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PRISMA_POOL_DEFAULTS,
  SESSION_STORE_QUERY_TIMEOUT_MS,
  connectionBudget,
  describePrismaPool,
  resolvePrismaPool,
} from "../databasePool.js";

/** Synthetic — never a real host or password. */
const BASE = "postgresql://postgres.ref:p%40ss$word!@pooler.example.invalid:5432/postgres";

describe("resolvePrismaPool", () => {
  it("appends the role's defaults when DATABASE_URL has none", () => {
    const { url, effective } = resolvePrismaPool(BASE, "api");
    const d = PRISMA_POOL_DEFAULTS.api;
    assert.equal(
      url,
      `${BASE}?connection_limit=${d.connection_limit}&pool_timeout=${d.pool_timeout}` +
        `&connect_timeout=${d.connect_timeout}&socket_timeout=${d.socket_timeout}`,
    );
    assert.equal(effective.connection_limit, String(d.connection_limit));
  });

  it("uses different budgets for the API and the worker", () => {
    const api = resolvePrismaPool(BASE, "api").effective;
    const worker = resolvePrismaPool(BASE, "worker").effective;
    assert.equal(api.connection_limit, "3");
    assert.equal(worker.connection_limit, "2");
    assert.ok(Number(worker.socket_timeout) > Number(api.socket_timeout));
  });

  it("lets parameters already in DATABASE_URL win, and keeps them byte for byte", () => {
    const explicit = `${BASE}?sslmode=require&options=-c%20search_path%3Dpublic&connection_limit=7`;
    const { url, effective } = resolvePrismaPool(explicit, "worker");
    assert.ok(url?.startsWith(`${explicit}&`), "existing text must not be re-serialized");
    assert.equal(effective.connection_limit, "7");
    assert.equal(url?.match(/connection_limit=/g)?.length, 1, "no duplicate parameter");
    assert.match(url ?? "", /pool_timeout=30/);
  });

  it("returns the URL untouched when every parameter is set", () => {
    const full = `${BASE}?connection_limit=1&pool_timeout=5&connect_timeout=5&socket_timeout=9`;
    assert.equal(resolvePrismaPool(full, "api").url, full);
  });

  it("handles a trailing '?' and a fragment", () => {
    assert.match(resolvePrismaPool(`${BASE}?`, "api").url ?? "", /\?connection_limit=3&/);
    const withHash = resolvePrismaPool(`${BASE}#frag`, "api").url ?? "";
    assert.ok(withHash.endsWith("#frag"));
    assert.match(withHash, /\/postgres\?connection_limit=3/);
  });

  it("leaves an unset or unparseable URL to Prisma's own error", () => {
    assert.equal(resolvePrismaPool(undefined, "api").url, undefined);
    assert.equal(resolvePrismaPool("   ", "api").url, undefined);
    assert.equal(resolvePrismaPool("not a url", "api").url, "not a url");
  });

  it("describes the pool without the host or the password", () => {
    const line = describePrismaPool("api", resolvePrismaPool(BASE, "api").effective);
    assert.match(line, /connection_limit=3/);
    assert.doesNotMatch(line, /pooler\.example|p%40ss|postgres\.ref/);
  });
});

describe("connection budget", () => {
  it("fits an overlapping deploy of both services plus the reserve into the pooler", () => {
    const b = connectionBudget();
    assert.ok(
      b.withReserve <= b.poolSize,
      `old+new api and worker need ${b.overlappingDeploy} + reserve = ${b.withReserve} > ${b.poolSize}`,
    );
  });
});

describe("session store query timeout", () => {
  it("is finite and no longer than the API's own query bound", () => {
    assert.ok(SESSION_STORE_QUERY_TIMEOUT_MS > 0);
    assert.ok(
      SESSION_STORE_QUERY_TIMEOUT_MS <= PRISMA_POOL_DEFAULTS.api.socket_timeout * 1000,
      "a session lookup must not outwait the request's other queries",
    );
  });
});
