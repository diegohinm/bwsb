import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SUPABASE_REQUEST_TIMEOUT_MS, fetchWithTimeout } from "../supabaseAdmin.js";

/**
 * The Supabase admin client's fetch: Storage calls run on a user's request
 * thread, so a hung upstream must fail instead of holding the request open.
 * No network — the "upstream" is a fake fetch.
 */

/** A fetch that never answers on its own; it only settles when aborted. */
function hangingFetch(): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fake = ((_input: unknown, init?: RequestInit) => {
    calls += 1;
    return new Promise<Response>((_resolve, reject) => {
      // A real hung socket keeps the event loop alive; so does this.
      const hold = setTimeout(() => reject(new Error("fake upstream never aborted")), 5_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(hold);
        reject(init.signal?.reason ?? new Error("aborted"));
      });
    });
  }) as typeof fetch;
  return { fetch: fake, calls: () => calls };
}

describe("fetchWithTimeout", () => {
  it("aborts a request the upstream never answers", async () => {
    const upstream = hangingFetch();
    const timed = fetchWithTimeout(30, upstream.fetch);
    const started = Date.now();
    await assert.rejects(timed("https://storage.example.invalid/object"), (err: Error) => {
      assert.equal(err.name, "TimeoutError");
      return true;
    });
    assert.ok(Date.now() - started < 2_000, "gave up at the timeout, not later");
    assert.equal(upstream.calls(), 1, "never retried");
  });

  it("passes a prompt response through untouched", async () => {
    const response = new Response("ok", { status: 200 });
    let seenSignal: AbortSignal | undefined;
    const timed = fetchWithTimeout(1_000, (async (_input: unknown, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return response;
    }) as typeof fetch);

    assert.equal(await timed("https://storage.example.invalid/object", { method: "POST" }), response);
    assert.ok(seenSignal, "the upstream receives an abort signal");
  });

  it("still honours a signal the caller passed", async () => {
    const upstream = hangingFetch();
    const timed = fetchWithTimeout(5_000, upstream.fetch);
    const controller = new AbortController();
    const pending = timed("https://storage.example.invalid/object", { signal: controller.signal });
    controller.abort(new Error("caller gave up"));
    await assert.rejects(pending, /caller gave up/);
  });

  it("bounds every Supabase request well inside a client's patience", () => {
    assert.ok(SUPABASE_REQUEST_TIMEOUT_MS > 0 && SUPABASE_REQUEST_TIMEOUT_MS <= 30_000);
  });
});
