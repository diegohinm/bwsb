import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { backoffDelayMs, isRetryableAfterAmbiguousFailure } from "../backoff.js";

describe("backoffDelayMs", () => {
  it("doubles from the base and keeps the ladder as the minimum wait", () => {
    const noJitter = { baseMs: 2_000, maxMs: 30_000, random: () => 0 };
    assert.deepEqual(
      [0, 1, 2, 3].map((a) => backoffDelayMs(a, noJitter)),
      [2_000, 4_000, 8_000, 16_000],
    );
  });

  it("caps the exponential part at maxMs", () => {
    assert.equal(backoffDelayMs(10, { baseMs: 2_000, maxMs: 30_000, random: () => 0 }), 30_000);
  });

  it("adds at most jitterRatio on top, so retries that failed together spread out", () => {
    const max = backoffDelayMs(1, { baseMs: 1_000, maxMs: 30_000, random: () => 0.999999 });
    assert.ok(max > 2_000 && max <= 2_500, `got ${max}`);

    const samples = new Set(
      Array.from({ length: 20 }, () => backoffDelayMs(2, { baseMs: 1_000, maxMs: 30_000 })),
    );
    assert.ok(samples.size > 1, "real randomness must produce different delays");
    for (const d of samples) assert.ok(d >= 4_000 && d <= 5_000, `out of range: ${d}`);
  });
});

describe("isRetryableAfterAmbiguousFailure", () => {
  it("treats reads as idempotent and POST/PATCH as not", () => {
    assert.equal(isRetryableAfterAmbiguousFailure("GET"), true);
    assert.equal(isRetryableAfterAmbiguousFailure("get"), true);
    assert.equal(isRetryableAfterAmbiguousFailure("DELETE"), true);
    assert.equal(isRetryableAfterAmbiguousFailure("POST"), false);
    assert.equal(isRetryableAfterAmbiguousFailure("PATCH"), false);
  });

  it("lets the caller declare a POST that is really a read", () => {
    assert.equal(isRetryableAfterAmbiguousFailure("POST", true), true);
    assert.equal(isRetryableAfterAmbiguousFailure("GET", false), false);
  });
});
