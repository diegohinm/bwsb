import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sharedResult } from "../sharedResult.js";

/**
 * The cache in front of GET /api/ingestion/status: a burst of callers costs one
 * set of database reads, never one per request. No database — the computation
 * is a counter.
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("sharedResult", () => {
  it("runs one computation for concurrent callers", async () => {
    let calls = 0;
    const gate = deferred<string>();
    const get = sharedResult(() => {
      calls += 1;
      return gate.promise;
    }, 10_000);

    const all = Promise.all([get(), get(), get()]);
    gate.resolve("status");
    assert.deepEqual(await all, ["status", "status", "status"]);
    assert.equal(calls, 1);
  });

  it("reuses a result inside the TTL and recomputes after it", async () => {
    let clock = 1_000;
    let calls = 0;
    const get = sharedResult(async () => ++calls, 10_000, () => clock);

    assert.equal(await get(), 1);
    clock += 9_999;
    assert.equal(await get(), 1, "still inside the TTL");
    clock += 1;
    assert.equal(await get(), 2, "TTL elapsed");
    assert.equal(calls, 2);
  });

  it("does not cache a failure, so a database blip is not served for the whole TTL", async () => {
    let calls = 0;
    const get = sharedResult(async () => {
      calls += 1;
      if (calls === 1) throw new Error("database unreachable");
      return "recovered";
    }, 10_000);

    await assert.rejects(get(), /database unreachable/);
    assert.equal(await get(), "recovered");
    assert.equal(calls, 2);
  });

  it("shares a failure with the callers that were waiting on it", async () => {
    let calls = 0;
    const gate = deferred<string>();
    const get = sharedResult(() => {
      calls += 1;
      return gate.promise;
    }, 10_000);

    const a = get();
    const b = get();
    gate.reject(new Error("timed out"));
    await assert.rejects(a, /timed out/);
    await assert.rejects(b, /timed out/);
    assert.equal(calls, 1);
  });
});
