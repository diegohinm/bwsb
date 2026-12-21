import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { banbetRunVerdict } from "../syncWsbBanbets.job.js";

/**
 * A banbet sync whose collection request failed used to be recorded as plain
 * "success" (worker_runs 2026-12-21: providerErrors ["arctic shift 530: …"],
 * newConfirmedBanbets 0, every tick). A failure must read as a failure, and a
 * quiet healthy run must still read as quiet.
 */

const HTML_530 =
  'arctic shift 530: <!doctype html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->';

describe("banbetRunVerdict", () => {
  it("reports a quiet clean run as success_without_change", () => {
    assert.deepEqual(banbetRunVerdict({ quiet: true, collectionErrors: [], databaseErrors: 0 }), {
      status: "success_without_change",
    });
  });

  it("reports a clean run that changed something as success", () => {
    assert.deepEqual(banbetRunVerdict({ quiet: false, collectionErrors: [], databaseErrors: 0 }), {
      status: "success",
    });
  });

  it("reports a failed collection request as an error, never as success", () => {
    const v = banbetRunVerdict({ quiet: true, collectionErrors: [HTML_530], databaseErrors: 0 });
    assert.equal(v.status, "error");
    assert.ok(v.status === "error");
    assert.match(v.message, /bot comment collection failed \(arctic shift 530:/);
    assert.match(v.message, /checkpoint not advanced/);
    assert.doesNotMatch(v.message, /<|doctype/i, "the upstream HTML page is not copied into the log");
  });

  it("is an error even when other steps changed something", () => {
    const v = banbetRunVerdict({ quiet: false, collectionErrors: [HTML_530], databaseErrors: 0 });
    assert.equal(v.status, "error");
  });

  it("reports database write errors as an error", () => {
    const v = banbetRunVerdict({ quiet: true, collectionErrors: [], databaseErrors: 2 });
    assert.equal(v.status, "error");
    assert.ok(v.status === "error");
    assert.match(v.message, /2 database write error\(s\)/);
  });
});
