import "./providerRetryEnv.js";

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { MindcaseSocialDataProvider } from "../social/providers/mindcaseSocialData.provider.js";
import { DatabentoMarketDataProvider } from "../market-data/providers/databentoMarketData.provider.js";

/**
 * Retry rules of the two paid providers' own HTTP paths, against a stubbed
 * fetch (no network, no real keys):
 *
 *   Mindcase  POST /agents/.../run starts a BILLED job → no retry after a 5xx,
 *             timeout or network error; a 4xx is never retried; GETs (result
 *             polls) still retry transient failures.
 *   Databento timeseries.get_range is a read → one retry on a transient
 *             failure, none on a 4xx.
 */

type Step = { status: number; text?: string } | "network";

const realFetch = globalThis.fetch;
let calls = 0;

function stubFetch(steps: Step[]): void {
  calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    const step = steps[Math.min(calls - 1, steps.length - 1)]!;
    if (step === "network") throw new TypeError("fetch failed");
    return new Response(step.text ?? "{}", { status: step.status });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

type Requester = { request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> };
const mindcase = () => new MindcaseSocialDataProvider() as unknown as Requester;

type RangeQuery = { dataset: string; symbols: string; schema: string; start: string; end: string };
type RangeRequester = { request(query: RangeQuery): Promise<unknown[]> };
const databento = () => new DatabentoMarketDataProvider() as unknown as RangeRequester;
const RANGE: RangeQuery = {
  dataset: "EQUS.MINI",
  symbols: "SPY",
  schema: "ohlcv-1d",
  start: "2026-12-01",
  end: "2026-12-02",
};

describe("Mindcase social provider retries", () => {
  it("does not repeat a job-creating POST after a 5xx", async () => {
    stubFetch([{ status: 503 }, { status: 200 }]);
    await assert.rejects(mindcase().request("POST", "/agents/reddit/posts/run", { URL: "x" }));
    assert.equal(calls, 1);
  });

  it("does not repeat a job-creating POST after a network error", async () => {
    stubFetch(["network", { status: 200 }]);
    await assert.rejects(mindcase().request("POST", "/agents/reddit/posts/run", {}));
    assert.equal(calls, 1);
  });

  it("never retries a 4xx (it used to, through its own catch block)", async () => {
    stubFetch([{ status: 404 }, { status: 200 }]);
    await assert.rejects(mindcase().request("GET", "/jobs/abc/results"), /-> 404/);
    assert.equal(calls, 1);
  });

  it("still retries a result poll (GET) after a 5xx", async () => {
    stubFetch([{ status: 502 }, { status: 200, text: '{"status":"completed"}' }]);
    const body = await mindcase().request("GET", "/jobs/abc/results");
    assert.deepEqual(body, { status: "completed" });
    assert.equal(calls, 2);
  });
});

describe("Databento get_range retries", () => {
  it("does not retry a 4xx", async () => {
    stubFetch([{ status: 422, text: "schema not available" }, { status: 200 }]);
    await assert.rejects(databento().request(RANGE), /Databento request failed: 422/);
    assert.equal(calls, 1);
  });

  it("retries a transient 5xx once and returns the data", async () => {
    stubFetch([{ status: 503 }, { status: 200, text: '{"close":"1"}\n' }]);
    const rows = await databento().request(RANGE);
    assert.equal(rows.length, 1);
    assert.equal(calls, 2);
  });

  it("gives up after one retry", async () => {
    stubFetch(["network"]);
    await assert.rejects(databento().request(RANGE));
    assert.equal(calls, 2);
  });
});
