import {
  BASE_MULTIPLIER,
  LOSS_MULTIPLIER,
  MAGNITUDE_EXPONENT,
  MAX_TARGET_MOVE_PCT,
  MIN_EFFECTIVE_DURATION_HOURS,
  REFERENCE_DURATION_HOURS,
  SCORE_VERSION,
  SPEED_EXPONENT,
} from "./banbetScore.config.js";

/**
 * YOLOPULSE BANBET SCORE (YBS), version 1.
 *
 * WHAT IT MEASURES, AND WHAT IT DOES NOT. It is a points competition over
 * published predictions: a bigger call resolved faster is worth more. It is
 * NOT a return, NOT a profit, and NOT a measure of trading skill — nobody
 * traded anything, and a prediction's score says nothing about position size,
 * risk taken or money made.
 *
 * WHY IT IS NOT JUST THE WSB WIN RATE. r/wallstreetbets ranks by wins and
 * losses, which makes a +0.9% call on META over fourteen minutes and a +30%
 * call on a small-cap over a month the same achievement. They are not, in
 * either direction: one is nearly a coin flip, the other is a real claim about
 * the world. YBS prices that difference.
 *
 *   R = |(target − entry) / entry| × 100     exact, from the published prices
 *   M = R ^ 0.8                              magnitude, concave
 *   V = (24 / max(T, 1)) ^ 0.3               speed, T in hours, floored at 1
 *
 *   won   →  +10 × M × V
 *   lost  →  −10 × M
 *   open / awaiting / expired → null
 *
 * DIRECTION IS DELIBERATELY ABSENT. A bear call that correctly predicted a 5%
 * fall scores exactly what a bull call predicting a 5% rise scores. The wager
 * is what is being judged, not the sentiment behind it.
 *
 * NULL IS A REAL ANSWER. A win whose duration the bot never published cannot
 * be scored, and inventing a duration would hand out points for a claim nobody
 * can check. The win is still a win and still counted in the record; only its
 * score is unavailable.
 */

export type BanbetScoreOutcome = "won" | "lost" | "open" | "awaiting_outcome" | "expired";

export interface BanbetScoreInput {
  entryPrice: number | null | undefined;
  targetPrice: number | null | undefined;
  outcome: BanbetScoreOutcome | string;
  /** Elapsed time the bot reported, in seconds. Required for a win. */
  durationSeconds: number | null | undefined;
}

export interface BanbetScoreResult {
  /** Unrounded. Round for presentation only, never before aggregation. */
  score: number;
  targetMovePct: number;
  magnitudeFactor: number;
  /** Null on a loss: there is no speed bonus for being wrong. */
  speedFactor: number | null;
  scoreVersion: number;
}

/** `|(target − entry) / entry| × 100`, or null if the prices cannot support it. */
export function targetMovePercent(
  entryPrice: number | null | undefined,
  targetPrice: number | null | undefined,
): number | null {
  // ABSENT IS NOT ZERO. `Number(null)` is 0, which would sail past a `>= 0`
  // check and turn a missing target into a $0 price target — a 100% move, and
  // a large score, invented out of a null column.
  if (entryPrice === null || entryPrice === undefined) return null;
  if (targetPrice === null || targetPrice === undefined) return null;

  const entry = Number(entryPrice);
  const target = Number(targetPrice);
  // A non-positive entry has no meaningful percentage, and a negative target
  // is not a price. Rejected rather than coerced.
  if (!Number.isFinite(entry) || entry <= 0) return null;
  if (!Number.isFinite(target) || target < 0) return null;
  const move = Math.abs((target - entry) / entry) * 100;
  return Number.isFinite(move) ? move : null;
}

/**
 * The score for one banbet, or null when the record cannot support one.
 *
 * Pure and total: no clock, no database, no provider. The same inputs give the
 * same number on any machine and in any year, which is what makes a stored
 * `scoreVersion` enough to reproduce a historical leaderboard.
 */
export function calculateBanbetScore(input: BanbetScoreInput): BanbetScoreResult | null {
  const targetMovePct = targetMovePercent(input.entryPrice, input.targetPrice);
  if (targetMovePct === null) return null;

  // A target nothing could reach is a joke, not a prediction. Scored as
  // unavailable rather than clamped — see MAX_TARGET_MOVE_PCT.
  if (targetMovePct > MAX_TARGET_MOVE_PCT) return null;

  // A zero-move "prediction" has zero magnitude, and therefore zero points.
  // Not null: the arithmetic is well defined and the bet was really resolved.
  const magnitudeFactor = Math.pow(targetMovePct, MAGNITUDE_EXPONENT);
  if (!Number.isFinite(magnitudeFactor)) return null;

  if (input.outcome === "lost") {
    return {
      score: -BASE_MULTIPLIER * LOSS_MULTIPLIER * magnitudeFactor,
      targetMovePct,
      magnitudeFactor,
      // A loss is penalised by magnitude ALONE. Dividing the penalty by the
      // time taken would make a bet with a distant deadline cheaper to lose,
      // which rewards padding the horizon.
      speedFactor: null,
      scoreVersion: SCORE_VERSION,
    };
  }

  // Only officially resolved wins and losses score in V1. Anything still
  // running, awaiting the bot, or expired without a verdict has no outcome to
  // price.
  if (input.outcome !== "won") return null;

  const durationSeconds = Number(input.durationSeconds);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return null;

  const durationHours = durationSeconds / 3600;
  const speedFactor = Math.pow(
    REFERENCE_DURATION_HOURS / Math.max(durationHours, MIN_EFFECTIVE_DURATION_HOURS),
    SPEED_EXPONENT,
  );
  if (!Number.isFinite(speedFactor)) return null;

  return {
    score: BASE_MULTIPLIER * magnitudeFactor * speedFactor,
    targetMovePct,
    magnitudeFactor,
    speedFactor,
    scoreVersion: SCORE_VERSION,
  };
}

/** Two decimals, for display only. Aggregation uses the unrounded score. */
export function formatScore(score: number): number {
  return Math.round(score * 100) / 100;
}
