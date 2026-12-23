import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { validationDetail } from "../providers/mindcaseSocialData.provider.js";

/**
 * Audit 2026-12-21: every Mindcase thread-comments call since 2026-11-26 was
 * stored as "Mindcase POST /agents/reddit/comments/run -> 422" — the upstream's
 * reason was discarded, so the payload could not be corrected without probing
 * a metered API. The reason now travels with the error, scrubbed and bounded.
 */
const body = (text: string) => ({ text: async () => text });

describe("validationDetail (Mindcase 422 body)", () => {
  it("keeps the field the agent refused", async () => {
    const detail = await validationDetail(
      body(JSON.stringify({ detail: [{ loc: ["body", "params", "postUrls"], msg: "field required" }] })),
      "sk-live-123",
    );
    assert.ok(detail && /postUrls|field required/.test(detail), String(detail));
  });

  it("scrubs credentials and our own key, and caps the length", async () => {
    const detail = await validationDetail(
      body(JSON.stringify({ message: `bad request for sk-live-123 Bearer abc.def token=zzz ${"x".repeat(500)}` })),
      "sk-live-123",
    );
    assert.ok(detail);
    assert.doesNotMatch(detail!, /sk-live-123|abc\.def|zzz/);
    assert.ok(detail!.length <= 300);
  });

  it("returns null for an unreadable or empty body", async () => {
    assert.equal(await validationDetail({ text: async () => { throw new Error("gone"); } }, undefined), null);
    assert.equal(await validationDetail(body(""), undefined), null);
  });
});
