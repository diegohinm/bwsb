import { prisma } from "../../lib/prisma.js";
// ORDER MATTERS: the provider module must load before marketCoverage. They are
// in an import cycle (marketCoverage → candleCache → provider → marketCoverage)
// that only resolves when the provider is entered first; entering through
// marketCoverage makes the provider's module-level instance read
// `prismaCoverageStore` before it is initialized.
import { databentoCandleCoverageKey } from "../market-data/providers/databentoMarketData.provider.js";
import { mergeSpans, subtractSpans, type Span } from "../market-data/marketCoverage.js";
import { regularSessionSpans } from "../market/usMarketCalendar.js";
import { calculateYoloScore, targetTouched, type BetDirection } from "./yoloScore.service.js";

/**
 * BET RESOLUTION — did the price reach the target before the deadline, and can
 * we PROVE the answer?
 *
 * TOUCH, NOT CLOSE. A call for $850 that prints $850.01 at 10:14 and settles at
 * $840 was right: the author claimed the price would get there, not that it
 * would stay. So every bar in the window is examined and the high (for UP) or
 * the low (for DOWN) decides.
 *
 * EVIDENCE, NOT ABSENCE. A loss is a claim about EVERY minute of the window:
 * "the price never got there". The only record that can support it is the
 * coverage ledger (`market_data_coverage`), which says which intervals the
 * provider actually answered for — with bars, or verified empty (no trades:
 * a halt, an illiquid minute). Stored bars alone cannot: a minute with no bar
 * may be a minute nobody downloaded. So:
 *
 *   complete coverage + a touch                → WON
 *   complete coverage + deadline + no touch    → LOST
 *   partial coverage + a conclusive touch      → WON (a printed trade is proof)
 *   partial coverage, nothing conclusive       → PENDING VERIFICATION
 *   no market data                             → PENDING VERIFICATION
 *
 * Pending is not stored as an outcome: the bet stays `active`, unscored, and is
 * re-examined on every sweep until the evidence arrives. That keeps it out of
 * every points total, and — because `protect_championship` refuses to finalize
 * a championship with any bet not won/lost — out of every prize decision.
 *
 * WHAT COUNTS AS EVIDENCE.
 *   - 1-minute bars only. The coverage ledger is kept per schema, and a coarser
 *     bar cannot say WHEN in its span a touch happened, so it cannot place a
 *     touch inside a window that starts or ends within it.
 *   - Regular sessions only (09:30 → close, early closes and holidays from the
 *     exchange calendar). The market data worker requests regular-session bars;
 *     an extended-hours bar is neither proof of a touch nor of its absence.
 *   - EDGE MINUTES. A bet placed at 10:14:30 shares the 10:14 bar with thirty
 *     seconds before it. That bar's high may have printed before the bet
 *     existed, so a touch in it is ambiguous; no touch in it still proves no
 *     touch in the part inside the window, because the high bounds every trade
 *     in the minute. The same holds for the minute the deadline falls in.
 *   - Bars from the same provider the coverage ledger describes, so a mock or
 *     fixture bar can never settle a real bet.
 *
 * The resolver never reaches a provider. It reads what the market-data worker
 * stored, so it costs nothing however often it runs.
 */

/** The bar width resolution is judged on. */
export const RESOLUTION_INTERVAL = "1m";
const MINUTE_MS = 60_000;

export interface ResolutionBar {
  timestamp: Date;
  high: number | null;
  low: number | null;
  close: number | null;
}

/** Why a bet whose deadline passed could not be decided yet. */
export type PendingReason =
  /** No regular-session price at all for the window: no bars, or no session. */
  | "no_market_data"
  /** Some regular-session minutes of the window were never downloaded. */
  | "incomplete_coverage"
  /** Every minute is covered, but the only touch is in a minute the window cuts. */
  | "edge_minute_ambiguous";

export type ResolutionOutcome =
  | {
      status: "won";
      resolvedAt: Date;
      resultPrice: number;
      interval: string;
      /** Whether every regular-session minute of the window was verified. */
      coverage: "complete" | "partial";
    }
  | { status: "lost"; resolvedAt: Date; resultPrice: number | null; interval: string }
  | { status: "active" }
  | { status: "pending_verification"; reason: PendingReason; unverifiedMs: number };

export interface ResolutionEvidence {
  /** Stored 1-minute bars overlapping the window. Any order. */
  bars: ResolutionBar[];
  /** Intervals the provider answered for (covered or verified empty). */
  verified: Span[];
  /** Regular sessions clipped to [entry, deadline). See regularSessionSpans. */
  sessions: Span[];
}

const floorMinute = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const ceilMinute = (ms: number) => Math.ceil(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Decide one bet from its evidence.
 *
 * PURE — the evidence arrives as an argument so every rule above is testable
 * without a database, and so a re-run on the same evidence gives the same
 * answer (the resolver is idempotent, not a second opinion).
 */
export function resolvePrediction(params: {
  direction: BetDirection;
  targetPrice: number;
  entryAt: Date;
  expiresAt: Date;
  now: Date;
  evidence: ResolutionEvidence;
}): ResolutionOutcome {
  const { direction, targetPrice, evidence } = params;
  const entryMs = params.entryAt.getTime();
  const expiryMs = params.expiresAt.getTime();
  const nowMs = params.now.getTime();

  // Sessions clipped to the window; their minute-aligned hull is what must be
  // verified (an edge minute is verified as a whole minute, or not at all).
  const sessions = mergeSpans(
    evidence.sessions
      .map((s) => ({ start: Math.max(s.start, entryMs), end: Math.min(s.end, expiryMs) }))
      .filter((s) => s.end > s.start),
  );
  const required = mergeSpans(sessions.map((s) => ({ start: floorMinute(s.start), end: ceilMinute(s.end) })));
  const verified = mergeSpans(evidence.verified);

  const ordered = [...evidence.bars].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  const full: ResolutionBar[] = [];
  const edge: ResolutionBar[] = [];
  for (const bar of ordered) {
    const start = bar.timestamp.getTime();
    const end = start + MINUTE_MS;
    // Outside every regular session of the window (extended hours, or before
    // entry / after the deadline): not evidence either way.
    if (!sessions.some((s) => start < s.end && end > s.start)) continue;
    if (sessions.some((s) => start >= s.start && end <= s.end)) full.push(bar);
    else edge.push(bar);
  }

  // A touch in a whole minute inside the window is proof, whatever else is
  // missing: a trade at or through the target printed while the bet was live.
  const touch = full.find((bar) => targetTouched(direction, targetPrice, bar));
  const unverifiedMs = required.reduce(
    (sum, span) => sum + subtractSpans(span, verified).reduce((s, g) => s + (g.end - g.start), 0),
    0,
  );
  if (touch) {
    return {
      status: "won",
      resolvedAt: touch.timestamp,
      resultPrice: direction === "up" ? touch.high! : touch.low!,
      interval: RESOLUTION_INTERVAL,
      coverage: unverifiedMs === 0 && required.length > 0 ? "complete" : "partial",
    };
  }

  // Not touched yet. Still running until the deadline passes.
  if (nowMs < expiryMs) return { status: "active" };

  const pending = (reason: PendingReason): ResolutionOutcome => ({
    status: "pending_verification",
    reason,
    unverifiedMs,
  });

  // No regular session inside the window at all: there is no regular-session
  // price to judge the call on, so it cannot be scored as a miss.
  if (required.length === 0) return pending("no_market_data");
  if (full.length === 0 && edge.length === 0) {
    // Nothing verified and nothing stored: no data. Verified throughout but no
    // trade in any minute (a symbol the provider has nothing for): still no
    // price, so no loss to award.
    return pending(unverifiedMs > 0 && verified.length > 0 ? "incomplete_coverage" : "no_market_data");
  }
  if (unverifiedMs > 0) return pending("incomplete_coverage");

  // A bar with no high (UP) or no low (DOWN) proves nothing about its minute.
  const extreme = (bar: ResolutionBar) => (direction === "up" ? bar.high : bar.low);
  if ([...full, ...edge].some((bar) => extreme(bar) === null)) return pending("incomplete_coverage");

  // Every minute is verified. A touch only in a minute the window cuts may have
  // printed outside the window: not conclusive either way.
  if (edge.some((bar) => targetTouched(direction, targetPrice, bar))) return pending("edge_minute_ambiguous");

  // Complete coverage, deadline passed, no trade reached the target: LOST.
  // The result price is the last close known to be inside the window.
  const last = [...full].reverse()[0] ?? null;
  return {
    status: "lost",
    resolvedAt: params.expiresAt,
    resultPrice: last?.close ?? null,
    interval: RESOLUTION_INTERVAL,
  };
}

/**
 * Everything `resolvePrediction` needs for one bet, read from the database.
 *
 * Coverage comes straight from `market_data_coverage` rows (covered or
 * verified empty, never invalidated). The read path's legacy inference —
 * "bars stored before coverage tracking count as covered" — is deliberately
 * NOT used: it exists so a chart does not re-buy old bars, and it would let a
 * hole between two stored bars pass for a verified quiet minute.
 */
export async function loadResolutionEvidence(
  ticker: string,
  entryAt: Date,
  expiresAt: Date,
): Promise<ResolutionEvidence> {
  const key = databentoCandleCoverageKey(RESOLUTION_INTERVAL);
  const symbol = ticker.toUpperCase();
  const from = new Date(floorMinute(entryAt.getTime()));
  const to = new Date(ceilMinute(expiresAt.getTime()));
  const [bars, coverage] = await Promise.all([
    prisma.marketCandle.findMany({
      where: {
        ticker: symbol,
        interval: RESOLUTION_INTERVAL,
        provider: key.provider,
        timestamp: { gte: from, lt: to },
      },
      orderBy: { timestamp: "asc" },
      select: { timestamp: true, high: true, low: true, close: true },
    }),
    prisma.marketDataCoverage.findMany({
      where: {
        provider: key.provider,
        dataset: key.dataset,
        dataSchema: key.schema,
        interval: key.interval,
        symbol,
        status: { in: ["covered", "empty"] },
        rangeEnd: { gt: from },
        rangeStart: { lt: to },
      },
      select: { rangeStart: true, rangeEnd: true },
    }),
  ]);
  return {
    bars: bars.map((r) => ({
      timestamp: r.timestamp,
      high: r.high === null ? null : Number(r.high),
      low: r.low === null ? null : Number(r.low),
      close: r.close === null ? null : Number(r.close),
    })),
    verified: coverage.map((c) => ({ start: c.rangeStart.getTime(), end: c.rangeEnd.getTime() })),
    sessions: regularSessionSpans(entryAt, expiresAt),
  };
}

export interface ResolveSweepResult {
  examined: number;
  won: number;
  lost: number;
  stillActive: number;
  /** Deadline passed, not decidable yet. Left active and unscored. */
  pendingVerification: number;
  pendingByReason: Record<PendingReason, number>;
}

/**
 * Resolve every YoloBet that can be resolved.
 *
 * Worker-side. Scoring happens HERE and not at creation, because `scoreDelta`
 * depends on the outcome; the difficulty components were frozen when the bet
 * was placed and are only re-stamped, never recomputed from today's volatility.
 */
export async function resolveDueYoloBets(now: Date = new Date()): Promise<ResolveSweepResult> {
  const open = await prisma.yoloBets.findMany({
    where: { status: "active" },
    orderBy: { expiresAt: "asc" },
    take: 500,
  });

  const result: ResolveSweepResult = {
    examined: open.length,
    won: 0,
    lost: 0,
    stillActive: 0,
    pendingVerification: 0,
    pendingByReason: { no_market_data: 0, incomplete_coverage: 0, edge_minute_ambiguous: 0 },
  };

  for (const bet of open) {
    const outcome = resolvePrediction({
      direction: bet.direction as BetDirection,
      targetPrice: Number(bet.targetPrice),
      entryAt: bet.entryTimestamp,
      expiresAt: bet.expiresAt,
      now,
      evidence: await loadResolutionEvidence(bet.ticker, bet.entryTimestamp, bet.expiresAt),
    });

    if (outcome.status === "active") {
      result.stillActive += 1;
      continue;
    }
    if (outcome.status === "pending_verification") {
      // No write: the bet stays active and unscored until the evidence exists.
      result.pendingVerification += 1;
      result.pendingByReason[outcome.reason] += 1;
      continue;
    }

    // The frozen volatility, not today's. See realizedVolatility.service.
    const scored = calculateYoloScore({
      entryPrice: Number(bet.entryPrice),
      targetPrice: Number(bet.targetPrice),
      createdAt: bet.entryTimestamp,
      expiresAt: bet.expiresAt,
      volatilityAtEntry: bet.volatilityAtEntry === null ? null : Number(bet.volatilityAtEntry),
      outcome: outcome.status,
    });

    await prisma.yoloBets.update({
      where: { id: bet.id },
      data: {
        status: outcome.status,
        resolvedAt: outcome.resolvedAt,
        resultPrice: outcome.resultPrice,
        ...(scored.scorable
          ? {
              targetMove: scored.targetMove,
              expectedMove: scored.expectedMove,
              difficulty: scored.difficulty,
              rawScore: scored.rawScore,
              scoreDelta: scored.scoreDelta,
              scoringVersion: scored.scoringVersion,
            }
          : {}),
      },
    });

    if (outcome.status === "won") result.won += 1;
    else result.lost += 1;
  }

  return result;
}
