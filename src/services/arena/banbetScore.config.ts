/**
 * YOLOPULSE BANBET SCORE (YBS) — every coefficient, in one place.
 *
 * Centralised so the formula has exactly one definition. The previous banbet
 * scoring reached for market candles and a volatility estimate, which meant
 * the number depended on data that may or may not have been collected, and the
 * same bet could score differently on two runs. V1 depends on nothing but the
 * three figures r/wallstreetbets' bot publishes in its own outcome message —
 * entry price, target price and elapsed time — so it is deterministic and costs
 * no provider request.
 */

/** Bumped whenever a coefficient or the shape of the formula changes. */
export const SCORE_VERSION = 1;

export const BASE_MULTIPLIER = 10;

/**
 * Below 1, so the reward for magnitude is CONCAVE: a 10% call is worth more
 * than a 5% one but not twice as much. Linear would make one lucky moonshot
 * outrank a season of good calls.
 */
export const MAGNITUDE_EXPONENT = 0.8;

/** Also concave, so speed matters without dominating magnitude. */
export const SPEED_EXPONENT = 0.3;

/** A day is the neutral pace: resolve in 24h and the speed factor is exactly 1. */
export const REFERENCE_DURATION_HOURS = 24;

/**
 * THE FLOOR THAT KEEPS THE SCORE FINITE. A target reached seconds after the
 * bet was placed would otherwise divide by something near zero and mint an
 * unbounded score — and the bot rounds to the minute anyway, so anything under
 * an hour is below the precision of the record. The real duration is still
 * stored and displayed; only the multiplier is clamped.
 */
export const MIN_EFFECTIVE_DURATION_HOURS = 1;

/** A loss subtracts the magnitude it would have earned, with no speed term. */
export const LOSS_MULTIPLIER = 1;

/**
 * THE PLAUSIBILITY CEILING, in percent, above which a bet gets no score.
 *
 * r/wallstreetbets produces joke bets, the bot accepts them, and the bot then
 * dutifully reports them as lost. One real example: `!banbet QQQ
 * 60000000000000000000` — a target of six times ten to the nineteen dollars,
 * a move of 9.4 × 10^18 percent, which scored −1.5 × 10^16 and single-handedly
 * swamped the cumulative total of all twelve hundred other banbets in the
 * table. Two more in the same corpus asked for 9,209% and 3,260%.
 *
 * A NULL SCORE, NOT A CLAMPED ONE. Clamping would still place the joke on the
 * leaderboard, merely at a survivable size. A target no instrument could reach
 * is not a falsifiable prediction, so it gets the same answer as a win with no
 * published duration: the record is kept in full, and its score is
 * unavailable.
 *
 * 1000% is a 10x. It is deliberately generous — a real micro-cap call can be
 * that aggressive — and it is a plausibility filter, not a claim about what is
 * achievable.
 */
export const MAX_TARGET_MOVE_PCT = 1_000;
