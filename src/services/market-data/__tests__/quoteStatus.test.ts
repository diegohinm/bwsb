import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { StoredQuote } from "../../../repositories/marketSnapshots.repository.js";
import { currentSessionOpen, fromStored, unavailableQuote } from "../marketRead.service.js";

/**
 * QA-001 (2026-12-20): with Databento ingestion failing, the quote endpoints
 * served demo values stamped "now" for every symbol the worker had not
 * published, and GME's 2026-12-01 close as "Last regular-session close" on a
 * Sunday whose last session was 2026-12-18.
 */

// Sunday 2026-12-20 18:00 ET. Latest regular session: Fri 2026-12-18.
const SUNDAY = new Date("2026-12-20T23:00:00Z");
const FRIDAY_OPEN = "2026-12-18T14:30:00.000Z";

function stored(over: Partial<StoredQuote> = {}): StoredQuote {
  return {
    symbol: "GME",
    assetType: "equity",
    provider: "databento",
    source: "databento",
    displayMode: "delayed",
    session: "regular",
    price: 23.1,
    change: 0.2,
    changePct: 0.87,
    volume: 1000,
    timestamp: "2026-12-18T20:59:00.000Z",
    observedAt: "2026-12-18T20:59:00.000Z",
    storedAt: "2026-12-18T21:20:00.000Z",
    isMock: false,
    isDelayed: true,
    delayMinutes: 15,
    ...over,
  };
}

describe("currentSessionOpen", () => {
  it("is the latest regular session's opening bell (weekend → Friday)", () => {
    assert.equal(currentSessionOpen(SUNDAY)?.toISOString(), FRIDAY_OPEN);
  });
});

describe("fromStored — quoteStatus", () => {
  const open = currentSessionOpen(SUNDAY);

  it("labels the last completed session's close as current + last close", () => {
    const q = fromStored(stored(), false, open);
    assert.equal(q.quoteStatus, "current");
    assert.equal(q.isLastRegularClose, true);
    assert.match(q.warning ?? "", /Last regular-session close/);
  });

  it("flags an older session's price as outdated — not the last close", () => {
    const q = fromStored(
      stored({ observedAt: "2026-12-01T20:59:00.000Z", timestamp: "2026-12-01T20:59:00.000Z" }),
      false,
      open,
    );
    assert.equal(q.quoteStatus, "outdated");
    assert.equal(q.isLastRegularClose, false);
    assert.match(q.warning ?? "", /Outdated: .*2026-12-01 20:59 UTC/);
    // Still the stored evidence, with its own date — never re-stamped.
    assert.equal(q.price, 23.1);
    assert.equal(q.timestamp, "2026-12-01T20:59:00.000Z");
  });

  it("treats a row with no observation time as outdated", () => {
    const q = fromStored(stored({ observedAt: null }), false, open);
    assert.equal(q.quoteStatus, "outdated");
  });

  it("keeps a stored mock row labelled demo", () => {
    const q = fromStored(stored({ isMock: true, provider: "mock" }), false, open);
    assert.equal(q.quoteStatus, "demo");
  });
});

describe("unavailableQuote", () => {
  it("reports nothing it did not observe: null prices, null timestamp, not mock", () => {
    const q = unavailableQuote("RDDT");
    assert.equal(q.quoteStatus, "unavailable");
    assert.equal(q.isMock, false);
    assert.equal(q.timestamp, null);
    assert.equal(q.storedAt, null);
    for (const k of ["price", "bid", "ask", "open", "high", "low", "previousClose", "change", "changePct", "volume"] as const) {
      assert.equal(q[k], null, `${k} must be null`);
    }
    assert.equal(q.isLastRegularClose, false);
    assert.match(q.warning ?? "", /No stored quote/);
  });
});
