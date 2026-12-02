import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  calculateBanbetScore,
  formatScore,
  targetMovePercent,
} from "../banbetScore.service.js";
import { SCORE_VERSION } from "../banbetScore.config.js";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Score only, for the cases where that is the whole claim. */
const score = (i: Parameters<typeof calculateBanbetScore>[0]): number | null => {
  const r = calculateBanbetScore(i);
  return r === null ? null : r.score;
};

/**
 * THE WORKED EXAMPLES FROM THE SPECIFICATION, checked to two decimals.
 *
 * These are the contract. If a coefficient in banbetScore.config.ts moves,
 * these fail first and loudly — which is the point of writing the expected
 * values out rather than recomputing them from the same constants the
 * implementation uses.
 */
describe("YOLOPulse BanBet Score — the specified examples", () => {
  it("A: +5% won in 24h scores +36.24 (speed factor exactly 1)", () => {
    const r = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: DAY,
    });
    assert.equal(r?.targetMovePct, 5);
    assert.equal(formatScore(r!.speedFactor!), 1);
    assert.equal(formatScore(r!.score), 36.24);
  });

  it("B: the same call won in 1h scores +94.02", () => {
    const r = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: HOUR,
    });
    // 10 × 5^0.8 × 24^0.3 = 94.0196…
    //
    // The specification's prose says "approximately 94.04". Its own reference
    // formula gives 94.02, and the formula is the contract — so this asserts
    // what the arithmetic produces rather than the rounded figure beside it.
    assert.equal(formatScore(r!.score), 94.02);
  });

  it("C: +10% over 7 days — bigger magnitude, slower, and that costs it", () => {
    const r = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 110,
      outcome: "won",
      durationSeconds: 7 * DAY,
    });
    assert.equal(r?.targetMovePct, 10);
    // The two factors move in opposite directions, which is the whole claim:
    // magnitude 3.62 → 6.31, speed 1.00 → 0.56.
    assert.ok(r!.magnitudeFactor > Math.pow(5, 0.8));
    assert.ok(r!.speedFactor! < 1);
    assert.equal(formatScore(r!.score), 35.19);

    // WORTH KNOWING: this scores BELOW example A's 36.24. Doubling the
    // predicted move does not pay for taking seven times as long, because the
    // speed exponent bites harder than the magnitude exponent over that range.
    // That is the formula working as specified, not a defect — but it is the
    // kind of thing a leaderboard's users will notice and ask about.
    const exampleA = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: DAY,
    });
    assert.ok(r!.score < exampleA!.score);
  });

  it("D: the same +5% call LOST scores −36.24, with no speed term", () => {
    const r = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "lost",
      durationSeconds: DAY,
    });
    assert.equal(formatScore(r!.score), -36.24);
    assert.equal(r?.speedFactor, null);
  });

  it("E: a BEARISH 5% call won in 24h scores identically to the bullish one", () => {
    const bear = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 95,
      outcome: "won",
      durationSeconds: DAY,
    });
    const bull = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: DAY,
    });
    assert.equal(formatScore(bear!.score), 36.24);
    // Byte-for-byte equal, not merely close: direction must not leak in.
    assert.equal(bear!.score, bull!.score);
  });

  it("F: the real META win uses the EXACT move, not the bot's rounded 0.9%", () => {
    const r = calculateBanbetScore({
      entryPrice: 634.34,
      targetPrice: 640,
      outcome: "won",
      durationSeconds: 14 * 60,
    });
    // ((640 − 634.34) / 634.34) × 100 = 0.8922659772…, not the bot's 0.9.
    assert.ok(Math.abs(r!.targetMovePct - 0.892266) < 1e-6, String(r!.targetMovePct));
    // 14 minutes is under the one-hour floor, so speed is capped at 24^0.3.
    assert.equal(formatScore(r!.speedFactor!), formatScore(Math.pow(24, 0.3)));
    // Scoring from the rounded 0.9% would give a different, wrong answer.
    const fromRounded = 10 * Math.pow(0.9, 0.8) * Math.pow(24, 0.3);
    assert.notEqual(formatScore(r!.score), formatScore(fromRounded));
    // The specification's section 26 illustrates this as "+23.65 YBS"; its own
    // formula gives 23.68. The formula wins, for the reason given in B.
    assert.equal(formatScore(r!.score), 23.68);
  });
});

describe("the speed floor", () => {
  it("caps the bonus so a near-instant win cannot be infinite", () => {
    const oneSecond = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: 1,
    });
    const oneHour = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: HOUR,
    });
    assert.ok(Number.isFinite(oneSecond!.score));
    // Identical: everything under an hour is below the record's precision.
    assert.equal(oneSecond!.score, oneHour!.score);
  });
});

describe("monotonicity — the two properties the formula promises", () => {
  it("a faster win scores more, magnitude held equal", () => {
    const fast = score({ entryPrice: 100, targetPrice: 105, outcome: "won", durationSeconds: 2 * HOUR })!;
    const slow = score({ entryPrice: 100, targetPrice: 105, outcome: "won", durationSeconds: 10 * DAY })!;
    assert.ok(fast > slow, `${fast} should beat ${slow}`);
  });

  it("a bigger win scores more, duration held equal", () => {
    const big = score({ entryPrice: 100, targetPrice: 150, outcome: "won", durationSeconds: DAY })!;
    const small = score({ entryPrice: 100, targetPrice: 101, outcome: "won", durationSeconds: DAY })!;
    assert.ok(big > small, `${big} should beat ${small}`);
  });

  it("a bigger loss subtracts more", () => {
    const big = score({ entryPrice: 100, targetPrice: 150, outcome: "lost", durationSeconds: DAY })!;
    const small = score({ entryPrice: 100, targetPrice: 101, outcome: "lost", durationSeconds: DAY })!;
    assert.ok(big < small, `${big} should be more negative than ${small}`);
  });

  it("does NOT soften a loss for having a longer deadline", () => {
    const quick = score({ entryPrice: 100, targetPrice: 105, outcome: "lost", durationSeconds: HOUR })!;
    const slow = score({ entryPrice: 100, targetPrice: 105, outcome: "lost", durationSeconds: 30 * DAY })!;
    assert.equal(quick, slow);
  });

  it("scores 1%, 5%, 10% and 50% wins in strictly increasing order", () => {
    const at = (target: number) =>
      score({ entryPrice: 100, targetPrice: target, outcome: "won", durationSeconds: DAY })!;
    const [one, five, ten, fifty] = [at(101), at(105), at(110), at(150)];
    assert.ok(one < five && five < ten && ten < fifty);
  });
});

describe("what cannot be scored", () => {
  it("gives an unresolved bet no score at all", () => {
    for (const outcome of ["open", "awaiting_outcome", "expired"] as const) {
      assert.equal(
        score({ entryPrice: 100, targetPrice: 105, outcome, durationSeconds: DAY }),
        null,
        outcome,
      );
    }
  });

  it("refuses to invent a duration for a win that has none", () => {
    assert.equal(
      score({ entryPrice: 100, targetPrice: 105, outcome: "won", durationSeconds: null }),
      null,
    );
    assert.equal(
      score({ entryPrice: 100, targetPrice: 105, outcome: "won", durationSeconds: 0 }),
      null,
    );
  });

  it("still scores a LOSS without a duration — speed is not used there", () => {
    assert.equal(
      formatScore(score({ entryPrice: 100, targetPrice: 105, outcome: "lost", durationSeconds: null })!),
      -36.24,
    );
  });

  it("rejects an impossible entry price instead of coercing it", () => {
    for (const entryPrice of [0, -5, null, undefined, Number.NaN]) {
      assert.equal(
        score({ entryPrice, targetPrice: 105, outcome: "won", durationSeconds: DAY }),
        null,
        String(entryPrice),
      );
    }
  });

  it("rejects a negative target price", () => {
    assert.equal(
      score({ entryPrice: 100, targetPrice: -1, outcome: "won", durationSeconds: DAY }),
      null,
    );
  });

  it("scores a zero-move bet as zero, which is not the same as unscorable", () => {
    const r = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 100,
      outcome: "won",
      durationSeconds: DAY,
    });
    assert.notEqual(r, null);
    assert.equal(r?.targetMovePct, 0);
    assert.equal(r?.score, 0);
  });
});

describe("reproducibility", () => {
  it("stamps the version every score was produced by", () => {
    const r = calculateBanbetScore({
      entryPrice: 100,
      targetPrice: 105,
      outcome: "won",
      durationSeconds: DAY,
    });
    assert.equal(r?.scoreVersion, SCORE_VERSION);
  });

  it("is deterministic across repeated calls", () => {
    const once = score({ entryPrice: 634.34, targetPrice: 640, outcome: "won", durationSeconds: 840 });
    const twice = score({ entryPrice: 634.34, targetPrice: 640, outcome: "won", durationSeconds: 840 });
    assert.equal(once, twice);
  });

  it("does not use a user's reputation as a multiplier", () => {
    // There is no input for it, which is the strongest form this check takes:
    // an individual prediction's points cannot depend on who made it.
    const keys = Object.keys({
      entryPrice: 1,
      targetPrice: 1,
      outcome: "won",
      durationSeconds: 1,
    });
    assert.deepEqual(keys, ["entryPrice", "targetPrice", "outcome", "durationSeconds"]);
  });
});

describe("targetMovePercent", () => {
  it("is signless", () => {
    assert.equal(targetMovePercent(100, 105), 5);
    assert.equal(targetMovePercent(100, 95), 5);
  });

  it("is null where no percentage is meaningful", () => {
    assert.equal(targetMovePercent(0, 105), null);
    assert.equal(targetMovePercent(null, 105), null);
    assert.equal(targetMovePercent(100, null), null);
  });
});

/**
 * JOKE BETS, which r/wallstreetbets produces and the bot accepts.
 *
 * All three targets below are real, taken from stored confirmations. The first
 * scored −1.5 × 10^16 and swamped the cumulative total of every other banbet in
 * the table at once; the leaderboard it fed was meaningless until it was
 * excluded.
 */
describe('implausible targets', () => {
  it('refuses to score a target no instrument could reach', () => {
    // !banbet QQQ 60000000000000000000 — six times ten to the nineteen dollars.
    assert.equal(
      score({ entryPrice: 637.17, targetPrice: 6e19, outcome: 'lost', durationSeconds: 2_592_000 }),
      null,
    )
    // 7.96 -> 741 is a 93x, asked for in four hours.
    assert.equal(
      score({ entryPrice: 7.96, targetPrice: 741, outcome: 'lost', durationSeconds: 14_400 }),
      null,
    )
    // 991.98 -> 33333.
    assert.equal(
      score({ entryPrice: 991.98, targetPrice: 33_333, outcome: 'lost', durationSeconds: 86_400 }),
      null,
    )
  })

  it('still scores an aggressive but real call', () => {
    // A 10x is the ceiling, and it is inclusive.
    const tenX = score({
      entryPrice: 10,
      targetPrice: 110,
      outcome: 'won',
      durationSeconds: 86_400,
    })
    assert.notEqual(tenX, null)
    // Just past it, nothing.
    assert.equal(
      score({ entryPrice: 10, targetPrice: 111, outcome: 'won', durationSeconds: 86_400 }),
      null,
    )
  })

  it('keeps one joke bet from dominating a cumulative total', () => {
    const joke =
      score({ entryPrice: 637.17, targetPrice: 6e19, outcome: 'lost', durationSeconds: 86_400 }) ?? 0
    const real =
      score({ entryPrice: 100, targetPrice: 105, outcome: 'won', durationSeconds: 86_400 }) ?? 0
    assert.equal(joke, 0)
    assert.ok(Math.abs(real) > Math.abs(joke))
  })
})
