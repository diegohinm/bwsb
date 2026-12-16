import "./providerRetryEnv.js";

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { JobLeaseLostError, runUnderLease } from "../../lib/leaseFence.js";
import { requestJson } from "../../providers/reddit/httpClient.js";
import { DatabentoMarketDataProvider } from "../market-data/providers/databentoMarketData.provider.js";
import { MindcaseSocialDataProvider } from "../social/providers/mindcaseSocialData.provider.js";
import { newRequestStats, searchComments } from "../wsb/arcticShiftComments.client.js";

/**
 * LEASE LOSS DURING A PROVIDER RETRY — every shared provider HTTP client, with a
 * stubbed fetch (no network, no real keys, no database).
 *
 * An exclusive worker job that loses its lease may already be inside a
 * provider's retry loop. Checking the lease only on entry is not enough: the
 * loop would send its retry after another instance took the job and sent the
 * same paid request. Each client must therefore
 *
 *   1. stop during the backoff — the wait ends as soon as the lease is lost and
 *      no second request goes out;
 *   2. cancel the request in flight — the lease signal reaches `fetch`, and the
 *      cancellation is reported as the lease loss, never as a "timeout" that a
 *      GET would retry;
 *   3. still retry normally while the lease is held.
 */

type Step = { status: number; text?: string; headers?: Record<string, string> } | "hang";

const realFetch = globalThis.fetch;
let calls = 0;
let signals: (AbortSignal | undefined)[] = [];

/**
 * `onCall(n)` runs as request n (1-based) is made — that is where a test loses
 * the lease. A "hang" step behaves like undici when its signal aborts: it
 * rejects with the signal's reason.
 */
function stubFetch(steps: Step[], onCall: (n: number) => void = () => {}): void {
  calls = 0;
  signals = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    signals.push(init?.signal ?? undefined);
    onCall(calls);
    const step = steps[Math.min(calls - 1, steps.length - 1)]!;
    if (step === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    return new Response(step.text ?? "{}", { status: step.status, headers: step.headers });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A held lease, plus a way to lose it a few milliseconds from now. */
function lease() {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    loseSoon: () => {
      setTimeout(
        () => controller.abort(new JobLeaseLostError("test-job", "expired and taken over by another instance")),
        5,
      );
    },
  };
}

/** Run `fn` under `signal` and report how long it took to settle. */
async function timed<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<{ ms: number; result: Promise<T> }> {
  const started = Date.now();
  const result = runUnderLease(signal, fn);
  await result.catch(() => undefined);
  return { ms: Date.now() - started, result };
}

function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const { warn, error, log } = console;
  console.warn = () => {};
  console.error = () => {};
  console.log = () => {};
  return fn().finally(() => {
    Object.assign(console, { warn, error, log });
  });
}

type Requester = { request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> };
type Poller = { pollJob(jobId: string): Promise<unknown[]> };
const mindcase = () => new MindcaseSocialDataProvider() as unknown as Requester & Poller;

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

describe("Reddit httpClient (requestJson) under a job lease", () => {
  const base = {
    provider: "mindcase" as const,
    url: "https://api.mindcase.test/jobs/j1/results",
    method: "GET" as const,
    timeoutMs: 10_000,
    maxRetries: 3,
  };

  it("stops in the backoff after a 5xx when the lease is lost — no second request", async () => {
    const held = lease();
    stubFetch([{ status: 503 }, { status: 200 }], () => held.loseSoon());
    const { ms, result } = await timed(held.signal, () => requestJson({ ...base, retryDelayMs: 5_000 }));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1, "the retry must not be sent after the lease is lost");
    assert.ok(ms < 2_000, `backoff was not cut short (${ms}ms)`);
  });

  it("stops in a 429 Retry-After wait when the lease is lost — no second POST", async () => {
    const held = lease();
    stubFetch([{ status: 429, headers: { "retry-after": "20" } }, { status: 200 }], () => held.loseSoon());
    const { ms, result } = await quietly(() =>
      timed(held.signal, () => requestJson({ ...base, method: "POST", body: {}, retryDelayMs: 1 })),
    );
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(ms < 2_000, `Retry-After wait was not cut short (${ms}ms)`);
  });

  it("cancels the request in flight and does not retry it as a timeout", async () => {
    const held = lease();
    stubFetch(["hang", { status: 200 }], () => held.loseSoon());
    const { ms, result } = await timed(held.signal, () => requestJson({ ...base, retryDelayMs: 1 }));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1, "a GET cancelled by the lease must not be retried");
    assert.ok(signals[0]?.reason instanceof JobLeaseLostError, "fetch did not receive the lease signal");
    assert.ok(ms < 2_000, `in-flight request was not cancelled (${ms}ms)`);
  });

  it("still retries while the lease is held", async () => {
    stubFetch([{ status: 503 }, { status: 200, text: '{"ok":1}' }]);
    const body = await runUnderLease(new AbortController().signal, () => requestJson({ ...base, retryDelayMs: 1 }));
    assert.deepEqual(body, { ok: 1 });
    assert.equal(calls, 2);
  });
});

describe("Mindcase social provider under a job lease", () => {
  it("stops in the backoff after a 5xx when the lease is lost — no second request", async () => {
    const held = lease();
    stubFetch([{ status: 502 }, { status: 200 }], () => held.loseSoon());
    // Mindcase's backoff starts at 2s.
    const { ms, result } = await timed(held.signal, () => mindcase().request("GET", "/jobs/abc/results"));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(ms < 1_500, `backoff was not cut short (${ms}ms)`);
  });

  it("stops in a 429 Retry-After wait when the lease is lost — no second job-creating POST", async () => {
    const held = lease();
    stubFetch([{ status: 429, headers: { "retry-after": "20" } }, { status: 200 }], () => held.loseSoon());
    const { ms, result } = await quietly(() =>
      timed(held.signal, () => mindcase().request("POST", "/agents/reddit/posts/run", {})),
    );
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1, "a second billable POST was sent after the lease was lost");
    assert.ok(ms < 1_500, `Retry-After wait was not cut short (${ms}ms)`);
  });

  it("cancels the request in flight and does not retry it as a timeout", async () => {
    const held = lease();
    stubFetch(["hang", { status: 200 }], () => held.loseSoon());
    const { ms, result } = await timed(held.signal, () => mindcase().request("GET", "/jobs/abc/results"));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(signals[0]?.reason instanceof JobLeaseLostError, "fetch did not receive the lease signal");
    assert.ok(ms < 1_500, `in-flight request was not cancelled (${ms}ms)`);
  });

  it("stops polling a job when the lease is lost between polls", async () => {
    const held = lease();
    stubFetch([{ status: 200, text: '{"status":"running"}' }], () => held.loseSoon());
    // Poll interval defaults to 3s.
    const { ms, result } = await timed(held.signal, () => mindcase().pollJob("abc"));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(ms < 1_500, `poll wait was not cut short (${ms}ms)`);
  });

  it("still retries while the lease is held", async () => {
    stubFetch([{ status: 429, headers: { "retry-after": "0" } }, { status: 200, text: '{"jobId":"j1"}' }]);
    const body = await quietly(() =>
      runUnderLease(new AbortController().signal, () => mindcase().request("POST", "/agents/reddit/posts/run", {})),
    );
    assert.deepEqual(body, { jobId: "j1" });
    assert.equal(calls, 2);
  });
});

describe("Databento provider under a job lease", () => {
  it("stops in the backoff after a 5xx when the lease is lost — no second request", async () => {
    const held = lease();
    stubFetch([{ status: 503 }, { status: 200 }], () => held.loseSoon());
    // Databento's single retry waits at least 800ms.
    const { ms, result } = await timed(held.signal, () => databento().request(RANGE));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(ms < 600, `backoff was not cut short (${ms}ms)`);
  });

  it("cancels the request in flight and does not retry it", async () => {
    const held = lease();
    stubFetch(["hang", { status: 200 }], () => held.loseSoon());
    const { ms, result } = await timed(held.signal, () => databento().request(RANGE));
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(signals[0]?.reason instanceof JobLeaseLostError, "fetch did not receive the lease signal");
    assert.ok(ms < 600, `in-flight request was not cancelled (${ms}ms)`);
  });

  it("still retries while the lease is held", async () => {
    stubFetch([{ status: 503 }, { status: 200, text: '{"close":"1"}\n' }]);
    const rows = await runUnderLease(new AbortController().signal, () => databento().request(RANGE));
    assert.equal(rows.length, 1);
    assert.equal(calls, 2);
  });
});

describe("Arctic Shift comments client under a job lease", () => {
  const SLOW_DOWN = { status: 422, text: "Timeout. Maybe slow down a bit" };

  it("stops in the throttle backoff when the lease is lost — no second request", async () => {
    const held = lease();
    stubFetch([SLOW_DOWN, { status: 200, text: '{"data":[]}' }], () => held.loseSoon());
    // The throttle wait is at least 2s.
    const { ms, result } = await timed(held.signal, () =>
      searchComments({ author: "VisualMod" }, newRequestStats()),
    );
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(ms < 1_500, `throttle wait was not cut short (${ms}ms)`);
  });

  it("cancels the request in flight", async () => {
    const held = lease();
    stubFetch(["hang"], () => held.loseSoon());
    const { ms, result } = await timed(held.signal, () =>
      searchComments({ author: "VisualMod" }, newRequestStats()),
    );
    await assert.rejects(result, JobLeaseLostError);
    assert.equal(calls, 1);
    assert.ok(signals[0]?.reason instanceof JobLeaseLostError, "fetch did not receive the lease signal");
    assert.ok(ms < 1_500, `in-flight request was not cancelled (${ms}ms)`);
  });
});
