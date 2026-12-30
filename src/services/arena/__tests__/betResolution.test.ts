import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { regularSessionSpans } from "../../market/usMarketCalendar.js";
import {
  resolvePrediction,
  type ResolutionBar,
  type ResolutionOutcome,
} from "../betResolution.service.js";

/**
 * Resolution decides whether a call was right. Three ways to get it wrong that
 * all look reasonable in code: judging on the close (marks a correct intraday
 * call wrong), treating missing bars as "never touched" (marks an unknown
 * outcome as a loss), and trusting a minute the window only partly contains
 * (credits a touch that printed before the bet existed). All are tested here.
 *
 * Times are real exchange times so the calendar decides what a session is:
 * 2026-09-01 is a Tuesday, EDT, regular session 13:30Z → 20:00Z.
 */

type BetDirection = "up" | "down";

const m1 = (iso: string, high: number | null, low: number | null, close?: number): ResolutionBar => ({
  timestamp: new Date(iso),
  high,
  low,
  close: close ?? (high !== null && low !== null ? (high + low) / 2 : null),
});

function decide(p: {
  direction?: BetDirection;
  target: number;
  entry: string;
  expiry: string;
  now?: string;
  bars?: ResolutionBar[];
  verified?: [string, string][];
}): ResolutionOutcome {
  return resolvePrediction({
    direction: p.direction ?? "up",
    targetPrice: p.target,
    entryAt: new Date(p.entry),
    expiresAt: new Date(p.expiry),
    now: new Date(p.now ?? "2026-09-02T02:00:00Z"),
    evidence: {
      bars: p.bars ?? [],
      verified: (p.verified ?? []).map(([a, b]) => ({ start: Date.parse(a), end: Date.parse(b) })),
      sessions: regularSessionSpans(new Date(p.entry), new Date(p.expiry)),
    },
  });
}

const ENTRY = "2026-09-01T14:00:00Z";
const EXPIRY = "2026-09-01T19:00:00Z";
const SESSION: [string, string][] = [["2026-09-01T13:30:00Z", "2026-09-01T20:00:00Z"]];
const quiet = [m1("2026-09-01T14:00:00Z", 105, 99, 103), m1("2026-09-01T18:59:00Z", 110, 104, 108)];

describe("complete coverage", () => {
  it("WON when a whole minute in the window touches the target", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [...quiet, m1("2026-09-01T15:10:00Z", 121, 110, 118)],
    });
    assert.equal(outcome.status, "won");
    assert.equal((outcome as { resultPrice: number }).resultPrice, 121);
    assert.equal((outcome as { coverage: string }).coverage, "complete");
    assert.equal((outcome as { resolvedAt: Date }).resolvedAt.toISOString(), "2026-09-01T15:10:00.000Z");
  });

  /** The spec's example: $850.01 intraday, closes at $840. Still a win. */
  it("WON on an intraday touch the close gave back", () => {
    const outcome = decide({
      target: 850, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T14:30:00Z", 845, 830, 842), m1("2026-09-01T14:31:00Z", 850.01, 838, 840)],
    });
    assert.equal(outcome.status, "won");
  });

  it("counts an exact touch", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T16:00:00Z", 120, 110, 115)],
    });
    assert.equal(outcome.status, "won");
  });

  it("LOST when every minute is verified, the deadline passed and nothing touched", () => {
    const outcome = decide({ target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION, bars: quiet });
    assert.equal(outcome.status, "lost");
    // Resolved at the deadline, with the last close inside the window as context.
    assert.equal((outcome as { resolvedAt: Date }).resolvedAt.toISOString(), "2026-09-01T19:00:00.000Z");
    assert.equal((outcome as { resultPrice: number | null }).resultPrice, 108);
  });

  it("ignores a touch that happened after the deadline", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [...quiet, m1("2026-09-01T19:00:00Z", 130, 120, 128)],
    });
    assert.equal(outcome.status, "lost");
  });

  it("DOWN: WON on the low, LOST when the low holds", () => {
    const won = decide({
      direction: "down", target: 80, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T14:05:00Z", 101, 95, 97), m1("2026-09-01T14:06:00Z", 96, 79.5, 85)],
    });
    assert.equal(won.status, "won");
    assert.equal((won as { resultPrice: number }).resultPrice, 79.5);

    const lost = decide({
      direction: "down", target: 80, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T14:05:00Z", 101, 95, 97), m1("2026-09-01T14:06:00Z", 96, 80.5, 85)],
    });
    assert.equal(lost.status, "lost");
  });
});

/**
 * MISSING DATA IS NOT A LOSS. Without proof of every minute we do not know
 * what happened, and recording a loss would blame the bettor for our gap.
 */
describe("incomplete or missing data", () => {
  it("PENDING (no_market_data) with no bars and no coverage — never LOST", () => {
    const outcome = decide({ target: 120, entry: ENTRY, expiry: EXPIRY });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "no_market_data");
  });

  it("PENDING (incomplete_coverage) when bars exist but part of the window was never downloaded", () => {
    // The classic false loss: bars from a chart someone opened cover the
    // morning; the afternoon, where the target may have printed, is unknown.
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY,
      verified: [["2026-09-01T13:30:00Z", "2026-09-01T16:00:00Z"]],
      bars: [m1("2026-09-01T14:00:00Z", 105, 99, 103), m1("2026-09-01T15:59:00Z", 110, 104, 108)],
    });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "incomplete_coverage");
    assert.equal((outcome as { unverifiedMs: number }).unverifiedMs, 3 * 3_600_000);
  });

  it("PENDING when bars exist but no coverage was ever recorded for them", () => {
    // Stored bars alone cannot prove the minutes between them were quiet.
    const outcome = decide({ target: 120, entry: ENTRY, expiry: EXPIRY, bars: quiet });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "incomplete_coverage");
  });

  it("WON on partial coverage when a whole in-window minute is conclusive", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY,
      bars: [m1("2026-09-01T15:10:00Z", 121, 110, 118)],
    });
    assert.equal(outcome.status, "won");
    assert.equal((outcome as { coverage: string }).coverage, "partial");
  });

  it("PENDING (no_market_data) when every minute is verified empty: no price, no loss to award", () => {
    const outcome = decide({ target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "no_market_data");
  });

  it("PENDING when a bar in the window has no high (UP) — it proves nothing about its minute", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [...quiet, m1("2026-09-01T16:00:00Z", null, null, 118)],
    });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "incomplete_coverage");
  });
});

describe("trading halts and verified empty intervals", () => {
  it("LOST across a halt: minutes the provider verified as tradeless need no bar", () => {
    // Bars stop 15:00–16:30 (halted); coverage says the provider answered for
    // the whole session, so those minutes had no trade at all.
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY,
      verified: [["2026-09-01T13:30:00Z", "2026-09-01T15:00:00Z"], ["2026-09-01T15:00:00Z", "2026-09-01T20:00:00Z"]],
      bars: [m1("2026-09-01T14:59:00Z", 110, 104, 108), m1("2026-09-01T16:30:00Z", 112, 105, 109)],
    });
    assert.equal(outcome.status, "lost");
    assert.equal((outcome as { resultPrice: number | null }).resultPrice, 109);
  });
});

/**
 * PARTIAL MINUTES. A bet placed at 14:00:30 shares the 14:00 bar with thirty
 * seconds before it, and a deadline at 18:59:30 shares the 18:59 bar with
 * thirty seconds after it.
 */
describe("edge minutes", () => {
  const ENTRY_MID = "2026-09-01T14:00:30Z";
  const EXPIRY_MID = "2026-09-01T18:59:30Z";

  it("does not credit a touch in the minute the bet was placed in", () => {
    const outcome = decide({
      target: 120, entry: ENTRY_MID, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T14:00:00Z", 125, 99, 103), m1("2026-09-01T16:00:00Z", 110, 100, 105)],
    });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "edge_minute_ambiguous");
  });

  it("does not credit a touch in the minute the deadline falls in", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY_MID, verified: SESSION,
      bars: [m1("2026-09-01T16:00:00Z", 110, 100, 105), m1("2026-09-01T18:59:00Z", 125, 110, 121)],
    });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "edge_minute_ambiguous");
  });

  it("an untouched edge minute still proves its in-window part: LOST", () => {
    const outcome = decide({
      target: 120, entry: ENTRY_MID, expiry: EXPIRY_MID, verified: SESSION,
      bars: [m1("2026-09-01T14:00:00Z", 110, 99, 103), m1("2026-09-01T18:59:00Z", 111, 100, 104)],
    });
    assert.equal(outcome.status, "lost");
  });

  it("a whole-minute touch wins even when an edge minute is ambiguous", () => {
    const outcome = decide({
      target: 120, entry: ENTRY_MID, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T14:00:00Z", 125, 99, 103), m1("2026-09-01T14:01:00Z", 122, 110, 121)],
    });
    assert.equal(outcome.status, "won");
    assert.equal((outcome as { resolvedAt: Date }).resolvedAt.toISOString(), "2026-09-01T14:01:00.000Z");
  });

  it("an edge minute that was never downloaded is unverified", () => {
    const outcome = decide({
      target: 120, entry: ENTRY_MID, expiry: EXPIRY,
      verified: [["2026-09-01T14:01:00Z", "2026-09-01T20:00:00Z"]],
      bars: quiet.slice(1),
    });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "incomplete_coverage");
    assert.equal((outcome as { unverifiedMs: number }).unverifiedMs, 60_000);
  });
});

describe("market sessions", () => {
  it("only regular-session minutes have to be verified (overnight, weekend and holiday are not gaps)", () => {
    // Friday 2026-09-04 15:00 ET → Tuesday 2026-09-08 10:00 ET. Monday is
    // Labor Day: required minutes are Fri 19:00–20:00Z and Tue 13:30–14:00Z.
    const outcome = decide({
      target: 120, entry: "2026-09-04T19:00:00Z", expiry: "2026-09-08T14:00:00Z", now: "2026-09-09T00:00:00Z",
      verified: [["2026-09-04T19:00:00Z", "2026-09-04T20:00:00Z"], ["2026-09-08T13:30:00Z", "2026-09-08T14:00:00Z"]],
      bars: [m1("2026-09-04T19:30:00Z", 110, 100, 105), m1("2026-09-08T13:45:00Z", 111, 101, 106)],
    });
    assert.equal(outcome.status, "lost");
  });

  it("ignores extended-hours bars: neither a touch nor proof of none", () => {
    // 08:00 ET premarket touch; the regular minutes are verified and quiet.
    const outcome = decide({
      target: 120, entry: "2026-09-01T11:00:00Z", expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T12:00:00Z", 125, 110, 121), ...quiet],
    });
    assert.equal(outcome.status, "lost");
  });

  it("honours an early close: nothing after 13:00 ET has to be verified", () => {
    // 2026-11-27, the day after Thanksgiving, closes at 13:00 ET (18:00Z).
    const outcome = decide({
      target: 120, entry: "2026-11-27T15:00:00Z", expiry: "2026-11-27T21:00:00Z", now: "2026-11-28T00:00:00Z",
      verified: [["2026-11-27T14:30:00Z", "2026-11-27T18:00:00Z"]],
      bars: [m1("2026-11-27T16:00:00Z", 110, 100, 105)],
    });
    assert.equal(outcome.status, "lost");
  });

  it("PENDING (no_market_data) when the window contains no regular session at all", () => {
    const outcome = decide({
      target: 120, entry: "2026-09-05T14:00:00Z", expiry: "2026-09-05T19:00:00Z", now: "2026-09-06T00:00:00Z",
    });
    assert.equal(outcome.status, "pending_verification");
    assert.equal((outcome as { reason: string }).reason, "no_market_data");
  });
});

describe("the deadline", () => {
  it("stays active while the window is open and untouched", () => {
    const outcome = decide({ target: 120, entry: ENTRY, expiry: EXPIRY, now: "2026-09-01T16:00:00Z", bars: quiet.slice(0, 1) });
    assert.equal(outcome.status, "active");
  });

  it("wins before the deadline on a confirmed touch", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY, now: "2026-09-01T16:00:00Z",
      bars: [m1("2026-09-01T15:10:00Z", 121, 110, 118)],
    });
    assert.equal(outcome.status, "won");
  });
});

describe("bar ordering", () => {
  it("finds the FIRST touch even when bars arrive out of order", () => {
    const outcome = decide({
      target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION,
      bars: [m1("2026-09-01T17:00:00Z", 125, 115, 122), m1("2026-09-01T15:00:00Z", 121, 110, 118)],
    });
    assert.equal(outcome.status, "won");
    assert.equal((outcome as { resolvedAt: Date }).resolvedAt.toISOString(), "2026-09-01T15:00:00.000Z");
  });

  it("is idempotent — the same evidence always gives the same answer", () => {
    const input = { target: 120, entry: ENTRY, expiry: EXPIRY, verified: SESSION, bars: quiet };
    assert.deepEqual(decide(input), decide(input));
  });
});

describe("regularSessionSpans", () => {
  it("clips sessions to the window and skips weekends and holidays", () => {
    const spans = regularSessionSpans(new Date("2026-09-04T19:00:00Z"), new Date("2026-09-08T14:00:00Z"));
    assert.deepEqual(
      spans.map((s) => [new Date(s.start).toISOString(), new Date(s.end).toISOString()]),
      [
        ["2026-09-04T19:00:00.000Z", "2026-09-04T20:00:00.000Z"],
        ["2026-09-08T13:30:00.000Z", "2026-09-08T14:00:00.000Z"],
      ],
    );
  });

  it("is empty for an empty or inverted window", () => {
    assert.deepEqual(regularSessionSpans(new Date("2026-09-01T15:00:00Z"), new Date("2026-09-01T15:00:00Z")), []);
  });
});
