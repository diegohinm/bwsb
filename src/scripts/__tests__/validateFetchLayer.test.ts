import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RedditProviderError } from "../../providers/reddit/providerErrors.js";
import { BudgetExceededError } from "../../services/reddit/sources/budget.js";
import {
  cappedGate,
  DEFAULT_MAX_CREDITS,
  pagesToReach,
  probePlan,
  readMaxCredits,
  stopsTheProbe,
  TRIAL_CREDITS,
  type GateLog,
} from "../validateFetchLayer.js";

describe("FetchLayer validation probe: bounded by construction", () => {
  it("plans no more than the default cap, which fits inside the free trial", () => {
    const worst = probePlan().reduce((sum, s) => sum + s.maxCredits, 0);
    assert.ok(worst <= DEFAULT_MAX_CREDITS);
    assert.ok(DEFAULT_MAX_CREDITS <= TRIAL_CREDITS);
  });

  it("never accepts a cap above the trial credits, or a nonsense one", () => {
    assert.equal(readMaxCredits([]), DEFAULT_MAX_CREDITS);
    assert.equal(readMaxCredits(["--max-credits", "5"]), 5);
    assert.throws(() => readMaxCredits(["--max-credits", String(TRIAL_CREDITS + 1)]), /capped/);
    assert.throws(() => readMaxCredits(["--max-credits", "0"]), /positive/);
    assert.throws(() => readMaxCredits(["--max-credits", "2.5"]), /positive/);
  });

  it("the gate refuses the page that would pass the cap, and records page latency", async () => {
    const log: GateLog = [];
    let t = 0;
    const gate = cappedGate(3, log, () => (t += 100));
    const a = await gate.reserve(1);
    await gate.settle(a, { units: 1 });
    const b = await gate.reserve(2);
    await gate.settle(b, { units: 2 });
    await assert.rejects(() => gate.reserve(1), BudgetExceededError);
    assert.equal(gate.used(), 3);
    assert.deepEqual(log.map((p) => p.settledAt! - p.reservedAt), [100, 100]);
  });

  it("an empty page (0 units reported) gives its reservation back", async () => {
    const log: GateLog = [];
    const gate = cappedGate(1, log);
    const r = await gate.reserve(1);
    await gate.settle(r, { units: 0 });
    assert.equal(gate.used(), 0);
    await gate.reserve(1);
    assert.equal(gate.used(), 1);
  });

  it("stops on no credits, bad key, rate limit and its own cap; not on a 5xx", () => {
    assert.equal(stopsTheProbe(new BudgetExceededError("credits", "cap")), true);
    assert.equal(stopsTheProbe(new RedditProviderError("fetchlayer", "client", "402", 402)), true);
    assert.equal(stopsTheProbe(new RedditProviderError("fetchlayer", "client", "401", 401)), true);
    assert.equal(stopsTheProbe(new RedditProviderError("fetchlayer", "rate_limit", "429", 429)), true);
    assert.equal(stopsTheProbe(new RedditProviderError("fetchlayer", "server", "503", 503)), false);
  });

  it("extrapolates pages to the gap start from the measured span, or declines to", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    const start = new Date("2026-12-17T00:00:00Z"); // 324 h earlier
    assert.equal(pagesToReach(start, now, 6, 0.5), 3888);
    assert.equal(pagesToReach(start, now, 6, null), null);
    assert.equal(pagesToReach(start, now, 0, 1), null);
  });
});
