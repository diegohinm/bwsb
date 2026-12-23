import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { requestJson, serverErrorReason } from "../httpClient.js";
import { RedditProviderError } from "../providerErrors.js";

/**
 * Retry rules of the shared Reddit HTTP client, with a stubbed fetch — no
 * network, no provider.
 *
 *   - 429 is retried for every method (the upstream refused; nothing happened);
 *   - 5xx / timeout / network errors are retried for GET only: after a POST that
 *     starts a billable Mindcase job they are ambiguous, so they fail at once;
 *   - 4xx is never retried.
 */

type Step = { status: number; body?: unknown } | "network" | "hang";

const realFetch = globalThis.fetch;
let calls: { method: string }[] = [];

function stubFetch(steps: Step[]): void {
  calls = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(init?.method ?? "GET") });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    if (step === "network") throw new TypeError("fetch failed");
    if (step === "hang") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    }
    return new Response(JSON.stringify(step.body ?? {}), {
      status: step.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const base = {
  provider: "mindcase" as const,
  url: "https://api.mindcase.test/agents/reddit/posts/run",
  timeoutMs: 30,
  maxRetries: 2,
  retryDelayMs: 1,
};

function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const warn = console.warn;
  console.warn = () => {};
  return fn().finally(() => {
    console.warn = warn;
  });
}

describe("requestJson retries", () => {
  it("retries a GET after a 5xx and returns the eventual answer", async () => {
    stubFetch([{ status: 503 }, { status: 200, body: { ok: 1 } }]);
    const body = await requestJson<{ ok: number }>({ ...base, method: "GET" });
    assert.deepEqual(body, { ok: 1 });
    assert.equal(calls.length, 2);
  });

  it("does NOT retry a POST after a 5xx — the billable job may already exist", async () => {
    stubFetch([{ status: 502 }, { status: 200 }]);
    await assert.rejects(
      requestJson({ ...base, method: "POST", body: { URL: "x" } }),
      (err: unknown) => err instanceof RedditProviderError && err.kind === "server",
    );
    assert.equal(calls.length, 1);
  });

  it("does NOT retry a POST after a timeout or a network error", async () => {
    for (const failure of ["hang", "network"] as const) {
      stubFetch([failure, { status: 200 }]);
      await assert.rejects(
        requestJson({ ...base, method: "POST", body: {} }),
        (err: unknown) =>
          err instanceof RedditProviderError &&
          err.kind === (failure === "hang" ? "timeout" : "network"),
      );
      assert.equal(calls.length, 1, `${failure}: POST was repeated`);
    }
  });

  it("retries a GET after a timeout", async () => {
    stubFetch(["hang", { status: 200, body: { ok: 2 } }]);
    assert.deepEqual(await requestJson({ ...base, method: "GET" }), { ok: 2 });
    assert.equal(calls.length, 2);
  });

  it("retries a POST after a 429: the request was refused, not processed", async () => {
    stubFetch([{ status: 429 }, { status: 200, body: { jobId: "j1" } }]);
    const body = await quietly(() => requestJson({ ...base, method: "POST", body: {} }));
    assert.deepEqual(body, { jobId: "j1" });
    assert.equal(calls.length, 2);
  });

  it("retries a POST that the caller declares idempotent", async () => {
    stubFetch([{ status: 503 }, { status: 200, body: { ok: 3 } }]);
    assert.deepEqual(await requestJson({ ...base, method: "POST", idempotent: true }), { ok: 3 });
    assert.equal(calls.length, 2);
  });

  it("never retries a 4xx, for any method", async () => {
    stubFetch([{ status: 404 }, { status: 200 }]);
    await assert.rejects(requestJson({ ...base, method: "GET" }));
    assert.equal(calls.length, 1);
  });

  it("gives up after maxRetries on a persistent GET failure", async () => {
    stubFetch([{ status: 500 }]);
    await assert.rejects(requestJson({ ...base, method: "GET" }));
    assert.equal(calls.length, 3, "first attempt + 2 retries");
  });
});

/**
 * Arctic Shift cursors stored only `GET <url> -> 500` for days (2026-12-21/22):
 * the 5xx body was never read, so an upstream outage could not be told apart
 * from a request the archive refuses. The reason now travels in the message.
 */
describe("5xx reason in the error message", () => {
  it("appends the upstream's JSON error to the final 5xx error", async () => {
    stubFetch([{ status: 500, body: { error: "Timeout. Maybe slow down a bit" } }]);
    await assert.rejects(
      requestJson({ ...base, provider: "arctic_shift" as const, url: "https://archive.test/api/posts/search?subreddit=x", method: "GET" }),
      (err: unknown) =>
        err instanceof RedditProviderError &&
        err.kind === "server" &&
        err.status === 500 &&
        err.message.endsWith("-> 500 (upstream: Timeout. Maybe slow down a bit)"),
    );
  });

  it("keeps the bare message when the body says nothing", async () => {
    stubFetch([{ status: 502 }]);
    await assert.rejects(
      requestJson({ ...base, method: "GET" }),
      (err: unknown) => err instanceof RedditProviderError && err.message.endsWith("-> 502"),
    );
  });

  it("reduces HTML to text, caps the length and masks credentials", () => {
    assert.equal(serverErrorReason("<html><body><h1>502 Bad Gateway</h1><hr>nginx</body></html>"), "502 Bad Gateway nginx");
    assert.equal(serverErrorReason({ message: "bad key api_key=abc123 Bearer xyz.789" }), "bad key api_key=*** Bearer ***");
    assert.equal(serverErrorReason({}), null);
    assert.equal(serverErrorReason(undefined), null);
    const long = serverErrorReason("x".repeat(500))!;
    assert.ok(long.length <= 161 && long.endsWith("…"));
  });
});
