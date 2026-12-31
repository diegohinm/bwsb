import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { regularSessionSpans } from "../market/usMarketCalendar.js";
import { mergeSpans, subtractSpans, type Span } from "./marketCoverage.js";

/**
 * WHICH 1-MINUTE BARS THE ACTIVE PREDICTIONS STILL NEED — the resolution side of
 * the market symbol registry (marketPriority.service.ts ranks the same bets as
 * P0 for QUOTES; this decides their MINUTES).
 *
 * The defect it closes: a bet is settled from verified 1-minute coverage
 * (arena/betResolution.service.ts), but those bars were only ever bought when
 * somebody opened the ticker's chart. Resolution now depends on nothing a user
 * does: requirements are derived from the bets themselves, every run.
 *
 * LIFECYCLE WITHOUT BOOKKEEPING. A requirement exists while its bet is
 * `active` (that includes an expired bet the resolver is holding as
 * PENDING_VERIFICATION) and disappears when the bet is resolved or cancelled —
 * there is no registration row to forget to delete. The bars bought for it stay
 * (retention keeps an open bet's minutes, see retention/dataRetention.service).
 *
 * WHAT IS REQUIRED, exactly what the resolver reads:
 *   - 1-minute bars (RESOLUTION_INTERVAL), REGULAR SESSION ONLY: the resolver
 *     ignores extended-hours bars, so none are bought for it;
 *   - from the bet's entry to the earlier of its expiry and the display cutoff
 *     (now − MARKET_DATA_DELAY_MINUTES), minute-aligned the way the resolver
 *     aligns them (the entry and expiry minutes are included);
 *   - minus what market_data_coverage already proves (covered or verified
 *     empty), so a minute is never requested twice.
 * DEDUPLICATED BY INSTRUMENT: ten bets on NVDA are one instrument whose spans
 * are the union of theirs.
 */

const MINUTE_MS = 60_000;

/** Ticker symbols the provider can be asked for. Anything else is refused, not requested. */
const SYMBOL_PATTERN = /^[A-Z][A-Z0-9]{0,5}([.-][A-Z]{1,2})?$/;

export type ActivePrediction = {
  id: string;
  ticker: string;
  entryAt: Date;
  expiresAt: Date;
  /** Part of a championship (championship_bets): reported, and ranked first. */
  championship: boolean;
};

export type InstrumentRequirement = {
  ticker: string;
  /** Required regular-session minutes, merged, minute-aligned. */
  spans: Span[];
  predictions: number;
  championship: boolean;
  /** Soonest expiry among its predictions: the order instruments are served in. */
  soonestExpiry: number;
};

export type InstrumentPlan = InstrumentRequirement & {
  /** Required minus already covered. */
  missing: Span[];
  missingMinutes: number;
};

export function minutesIn(spans: readonly Span[]): number {
  return spans.reduce((n, s) => n + Math.max(0, Math.round((s.end - s.start) / MINUTE_MS)), 0);
}

export function isValidSymbol(ticker: string): boolean {
  return SYMBOL_PATTERN.test(ticker);
}

/**
 * Requirements per instrument, pure. `cutoffMs` is the newest instant a bar may
 * be bought for (the display delay); a prediction entered after it needs
 * nothing yet.
 */
export function requirementsFor(predictions: readonly ActivePrediction[], cutoffMs: number): InstrumentRequirement[] {
  const cutoffMinute = Math.floor(cutoffMs / MINUTE_MS) * MINUTE_MS;
  const byTicker = new Map<string, { spans: Span[]; predictions: number; championship: boolean; soonestExpiry: number }>();
  for (const p of predictions) {
    const ticker = p.ticker.trim().toUpperCase();
    const end = Math.min(p.expiresAt.getTime(), cutoffMinute);
    const entry = p.entryAt.getTime();
    const current = byTicker.get(ticker) ?? { spans: [], predictions: 0, championship: false, soonestExpiry: Infinity };
    current.predictions += 1;
    current.championship ||= p.championship;
    current.soonestExpiry = Math.min(current.soonestExpiry, p.expiresAt.getTime());
    if (end > entry) {
      for (const s of regularSessionSpans(new Date(entry), new Date(end))) {
        const start = Math.floor(s.start / MINUTE_MS) * MINUTE_MS;
        const stop = Math.min(Math.ceil(s.end / MINUTE_MS) * MINUTE_MS, cutoffMinute);
        if (stop > start) current.spans.push({ start, end: stop });
      }
    }
    byTicker.set(ticker, current);
  }
  return [...byTicker.entries()].map(([ticker, r]) => ({ ticker, ...r, spans: mergeSpans(r.spans) }));
}

/** Championship instruments first, then soonest expiry, then most predictions. */
export function servingOrder(a: InstrumentRequirement, b: InstrumentRequirement): number {
  return (
    Number(b.championship) - Number(a.championship) ||
    a.soonestExpiry - b.soonestExpiry ||
    b.predictions - a.predictions ||
    a.ticker.localeCompare(b.ticker)
  );
}

export type AcquisitionPlan = {
  /** Instruments to buy for now, with exactly the spans to buy. */
  selected: InstrumentPlan[];
  /** Nothing missing: verification is already possible from stored coverage. */
  alreadyCovered: string[];
  /** Over MARKET_PREDICTION_MAX_INSTRUMENTS this run. */
  deferredByCap: string[];
  /** Would exceed the daily minute budget. Their bets stay PENDING_VERIFICATION. */
  deferredByBudget: string[];
  /** Not a symbol the provider can be asked for, or unknown to the catalog. */
  invalid: string[];
  /** No required minute is published yet (entered after the cutoff). */
  nothingYet: string[];
  plannedMinutes: number;
};

/**
 * Apply coverage, the instrument cap and the daily budget, pure.
 * `covered(ticker)` returns the spans market_data_coverage already proves.
 */
export function planAcquisition(input: {
  requirements: readonly InstrumentRequirement[];
  covered: ReadonlyMap<string, readonly Span[]>;
  known: ReadonlySet<string>;
  maxInstruments: number;
  budgetRemaining: number;
}): AcquisitionPlan {
  const plan: AcquisitionPlan = {
    selected: [],
    alreadyCovered: [],
    deferredByCap: [],
    deferredByBudget: [],
    invalid: [],
    nothingYet: [],
    plannedMinutes: 0,
  };
  let budget = Math.max(0, input.budgetRemaining);
  for (const req of [...input.requirements].sort(servingOrder)) {
    if (!isValidSymbol(req.ticker) || !input.known.has(req.ticker)) {
      plan.invalid.push(req.ticker);
      continue;
    }
    if (req.spans.length === 0) {
      plan.nothingYet.push(req.ticker);
      continue;
    }
    const covered = input.covered.get(req.ticker) ?? [];
    const missing = req.spans.flatMap((span) => subtractSpans(span, covered));
    const missingMinutes = minutesIn(missing);
    if (missingMinutes === 0) {
      plan.alreadyCovered.push(req.ticker);
      continue;
    }
    if (plan.selected.length >= input.maxInstruments) {
      plan.deferredByCap.push(req.ticker);
      continue;
    }
    if (missingMinutes > budget) {
      plan.deferredByBudget.push(req.ticker);
      continue;
    }
    budget -= missingMinutes;
    plan.plannedMinutes += missingMinutes;
    plan.selected.push({ ...req, missing, missingMinutes });
  }
  return plan;
}

/**
 * Group the selected instruments' missing spans into provider requests: one per
 * distinct span, carrying every symbol missing exactly that span. After a first
 * acquisition the instruments bought together share their next increment
 * ([last edge, new edge)), so the steady state is one request per run.
 */
export function batchRequests(selected: readonly InstrumentPlan[]): Array<{ span: Span; symbols: string[] }> {
  const groups = new Map<string, { span: Span; symbols: string[] }>();
  for (const inst of selected) {
    for (const span of inst.missing) {
      const key = `${span.start}-${span.end}`;
      const group = groups.get(key) ?? { span, symbols: [] };
      group.symbols.push(inst.ticker);
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort((a, b) => a.span.start - b.span.start || a.span.end - b.span.end);
}

// ── Database reads (the job's default dependencies) ──────────────────────────

/** Every bet the resolver may still settle: status active, expired or not. */
export async function loadActivePredictions(): Promise<ActivePrediction[]> {
  const [bets, inChampionships] = await Promise.all([
    prisma.yoloBets.findMany({
      where: { status: "active" },
      select: { id: true, ticker: true, entryTimestamp: true, expiresAt: true },
    }),
    prisma.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT DISTINCT id FROM championship_bets WHERE status = 'active'`),
  ]);
  const championship = new Set(inChampionships.map((r) => r.id));
  return bets.map((b) => ({
    id: b.id,
    ticker: b.ticker,
    entryAt: b.entryTimestamp,
    expiresAt: b.expiresAt,
    championship: championship.has(b.id),
  }));
}

/** Which of these symbols the ticker catalog knows. */
export async function knownSymbols(tickers: readonly string[]): Promise<Set<string>> {
  if (tickers.length === 0) return new Set();
  const rows = await prisma.tickers.findMany({ where: { ticker: { in: [...tickers] } }, select: { ticker: true } });
  return new Set(rows.map((r) => r.ticker.toUpperCase()));
}

/** Symbol-minutes this job has requested since UTC midnight, from its own runs. */
export async function minutesRequestedToday(jobName: string, now: Date): Promise<number> {
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const rows = await prisma.$queryRaw<{ minutes: number | null }[]>(Prisma.sql`
    SELECT COALESCE(SUM((metadata->>'symbolMinutesRequested')::int), 0)::int AS minutes
      FROM worker_runs
     WHERE job_name = ${jobName}
       AND started_at >= ${midnight}
       AND metadata ? 'symbolMinutesRequested'`);
  return rows[0]?.minutes ?? 0;
}
