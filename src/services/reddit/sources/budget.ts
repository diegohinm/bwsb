import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";

import { prisma } from "../../../lib/prisma.js";
import type { RedditSourceId } from "./catalog.js";
import type { RedditSourcesConfig } from "./sourceConfig.js";

/**
 * THE SHARED MONTHLY BUDGET FOR PAID REDDIT PROVIDERS.
 *
 * One budget for FetchLayer + SocialTap + ScrapeCreators together (target
 * REDDIT_MONTHLY_TARGET_USD, hard maximum REDDIT_MONTHLY_BUDGET_USD), with an
 * optional per-provider cap inside it. The period is the UTC calendar month.
 *
 *   reserve  BEFORE a paid request: the maximum estimated charge is written as
 *            a `reserved` row, inside one transaction holding an advisory lock,
 *            after checking global + provider limits. Two workers cannot both
 *            squeeze under the limit: the second waits for the lock and sees
 *            the first one's reservation.
 *   settle   AFTER: the reservation becomes `settled` at the provider-reported
 *            charge when there is one, otherwise at the estimate (basis says
 *            which — an estimate is never presented as a billed amount).
 *   release  when the provider does not bill the outcome (documented: failed
 *            requests are free on all three).
 *
 * Fixed monthly commitments (subscriptions, prepaid packs attributed to the
 * month) are rows of kind `commitment`, so they count against the same limit.
 * Units included in a plan cost nothing until they run out.
 *
 * Thresholds: 70% warning, 90% critical, 100% blocks every paid request. Free
 * providers never touch this ledger.
 */

export class BudgetExceededError extends Error {
  readonly failureKind = "budget_exhausted" as const;
  constructor(
    readonly scope: "global" | "provider" | "disabled",
    message: string,
  ) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export type BudgetLevel = "ok" | "warning" | "critical" | "blocked";

export type ProviderSpend = {
  settledUsd: number;
  reservedUsd: number;
  commitmentUsd: number;
  unitsUsed: number;
};

export type BudgetSummary = {
  period: string;
  targetUsd: number;
  maxUsd: number;
  /** settled + outstanding reservations + commitments, all providers. */
  committedUsd: number;
  ratio: number;
  level: BudgetLevel;
  byProvider: Partial<Record<RedditSourceId, ProviderSpend>>;
  basisNote: string;
};

export type Reservation = {
  id: string;
  provider: RedditSourceId;
  period: string;
  estimatedUsd: number;
};

export type ReserveInput = {
  provider: RedditSourceId;
  operation: string;
  units: number;
  now?: Date;
};

export interface SpendLedger {
  reserve(input: ReserveInput): Promise<Reservation>;
  settle(id: string, actual: { actualUsd: number; basis: "estimated" | "provider_reported"; units: number }): Promise<void>;
  release(id: string, note?: string): Promise<void>;
  summary(period: string): Promise<BudgetSummary>;
}

export function budgetPeriod(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

export function budgetLevel(ratio: number, warn = 0.7, critical = 0.9): BudgetLevel {
  if (ratio >= 1) return "blocked";
  if (ratio >= critical) return "critical";
  if (ratio >= warn) return "warning";
  return "ok";
}

/**
 * The estimated charge for `units` more billable units this month, after the
 * units a subscription already includes. Pure.
 */
export function estimateChargeUsd(
  config: RedditSourcesConfig,
  provider: RedditSourceId,
  units: number,
  unitsUsedThisPeriod: number,
): number {
  const p = config.providers[provider];
  if (!p.paid) return 0;
  const freeLeft = Math.max(0, p.includedUnits - unitsUsedThisPeriod);
  const billable = Math.max(0, units - freeLeft);
  return Number((billable * p.unitPriceUsd).toFixed(6));
}

/**
 * THE LIMIT CHECK, pure. Throws BudgetExceededError, or returns the totals the
 * reservation would leave behind.
 */
export function checkReservation(params: {
  config: RedditSourcesConfig;
  provider: RedditSourceId;
  estimateUsd: number;
  committedGlobalUsd: number;
  committedProviderUsd: number;
}): { globalAfter: number; providerAfter: number } {
  const { config, provider, estimateUsd } = params;
  if (!config.paidProvidersEnabled && provider !== "mindcase") {
    throw new BudgetExceededError("disabled", "Paid Reddit providers are disabled (REDDIT_PAID_PROVIDERS_ENABLED=false).");
  }
  const globalAfter = params.committedGlobalUsd + estimateUsd;
  const providerAfter = params.committedProviderUsd + estimateUsd;
  const max = config.budget.monthlyMaxUsd;
  if (max <= 0 || globalAfter > max + 1e-9) {
    throw new BudgetExceededError(
      "global",
      `Shared Reddit budget exhausted: ${params.committedGlobalUsd.toFixed(4)} + ${estimateUsd.toFixed(4)} > ${max.toFixed(2)} USD this month.`,
    );
  }
  const cap = config.providers[provider].monthlyCapUsd;
  if (providerAfter > cap + 1e-9) {
    throw new BudgetExceededError(
      "provider",
      `${provider} monthly cap exhausted: ${params.committedProviderUsd.toFixed(4)} + ${estimateUsd.toFixed(4)} > ${cap.toFixed(2)} USD.`,
    );
  }
  return { globalAfter, providerAfter };
}

function summarize(
  config: RedditSourcesConfig,
  period: string,
  rows: { provider: string; kind: string; status: string; reserved: number; actual: number | null; estimated: number; units: number }[],
): BudgetSummary {
  const byProvider: Partial<Record<RedditSourceId, ProviderSpend>> = {};
  let committed = 0;
  for (const row of rows) {
    const id = row.provider as RedditSourceId;
    const spend = (byProvider[id] ??= { settledUsd: 0, reservedUsd: 0, commitmentUsd: 0, unitsUsed: 0 });
    if (row.kind === "commitment" || row.kind === "prepaid_purchase") {
      spend.commitmentUsd += row.actual ?? row.estimated;
      committed += row.actual ?? row.estimated;
    } else if (row.status === "reserved") {
      spend.reservedUsd += row.reserved;
      spend.unitsUsed += row.units;
      committed += row.reserved;
    } else if (row.status === "settled") {
      const value = row.actual ?? row.estimated;
      spend.settledUsd += value;
      spend.unitsUsed += row.units;
      committed += value;
    }
  }
  const max = config.budget.monthlyMaxUsd;
  const ratio = max > 0 ? committed / max : committed > 0 ? 1 : 0;
  return {
    period,
    targetUsd: config.budget.monthlyTargetUsd,
    maxUsd: max,
    committedUsd: Number(committed.toFixed(6)),
    ratio: Number(ratio.toFixed(4)),
    level: budgetLevel(ratio, config.budget.warnRatio, config.budget.criticalRatio),
    byProvider,
    basisNote:
      "Settled rows use the provider-reported charge when one was returned, otherwise the documented price (estimate). Not an invoice.",
  };
}

/** The production ledger, in PostgreSQL. */
export function createPrismaSpendLedger(config: RedditSourcesConfig): SpendLedger {
  const LOCK_KEY = 74_031_229; // arbitrary, constant: "the reddit paid budget"

  type Row = { provider: string; kind: string; status: string; reserved: number; actual: number | null; estimated: number; units: number };
  async function rowsFor(tx: { $queryRaw: typeof prisma.$queryRaw }, period: string): Promise<Row[]> {
    return tx.$queryRaw<Row[]>(Prisma.sql`
      SELECT provider, kind, status,
             reserved_usd::float8 AS reserved,
             actual_usd::float8   AS actual,
             estimated_usd::float8 AS estimated,
             units
        FROM reddit_provider_spend
       WHERE period = ${period} AND status <> 'released'`);
  }

  return {
    async reserve(input) {
      const now = input.now ?? new Date();
      const period = budgetPeriod(now);
      const id = randomUUID();
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
        // Commitments first, idempotently, so a subscription counts from the
        // first paid request of the month even if nobody recorded it by hand.
        const commitment = config.providers[input.provider].monthlyCommitmentUsd;
        if (commitment > 0) {
          await tx.$executeRaw`
            INSERT INTO reddit_provider_spend (provider, period, kind, status, estimated_usd, actual_usd, basis, note)
            VALUES (${input.provider}, ${period}, 'commitment', 'settled', ${commitment}, ${commitment}, 'estimated',
                    'Configured monthly commitment')
            ON CONFLICT (provider, period) WHERE kind = 'commitment' DO NOTHING`;
        }
        const summary = summarize(config, period, await rowsFor(tx, period));
        const mine = summary.byProvider[input.provider];
        const estimate = estimateChargeUsd(config, input.provider, input.units, mine?.unitsUsed ?? 0);
        checkReservation({
          config,
          provider: input.provider,
          estimateUsd: estimate,
          committedGlobalUsd: summary.committedUsd,
          committedProviderUsd: (mine?.settledUsd ?? 0) + (mine?.reservedUsd ?? 0) + (mine?.commitmentUsd ?? 0),
        });
        await tx.$executeRaw`
          INSERT INTO reddit_provider_spend (id, provider, period, kind, status, operation, reserved_usd, estimated_usd, units)
          VALUES (${id}::uuid, ${input.provider}, ${period}, 'reservation', 'reserved', ${input.operation},
                  ${estimate}, ${estimate}, ${input.units})`;
        return { id, provider: input.provider, period, estimatedUsd: estimate };
      }, { timeout: 15_000 });
    },
    async settle(id, actual) {
      await prisma.$executeRaw`
        UPDATE reddit_provider_spend
           SET status = 'settled', actual_usd = ${actual.actualUsd}, basis = ${actual.basis},
               units = ${actual.units}, settled_at = now()
         WHERE id = ${id}::uuid AND status = 'reserved'`;
    },
    async release(id, note) {
      await prisma.$executeRaw`
        UPDATE reddit_provider_spend
           SET status = 'released', note = ${note ?? null}, settled_at = now()
         WHERE id = ${id}::uuid AND status = 'reserved'`;
    },
    async summary(period) {
      return summarize(config, period, await rowsFor(prisma, period));
    },
  };
}

/**
 * The same ledger in memory, with the same serialization guarantee (a promise
 * chain plays the advisory lock). For tests and for dry-run cost planning.
 */
export function createMemorySpendLedger(config: RedditSourcesConfig): SpendLedger & {
  rows: { id: string; provider: string; period: string; kind: string; status: string; reserved: number; actual: number | null; estimated: number; units: number }[];
} {
  const rows: {
    id: string; provider: string; period: string; kind: string; status: string;
    reserved: number; actual: number | null; estimated: number; units: number;
  }[] = [];
  let lock: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  };
  const live = (period: string) => rows.filter((r) => r.period === period && r.status !== "released");

  return {
    rows,
    reserve(input) {
      return serialized(async () => {
        const now = input.now ?? new Date();
        const period = budgetPeriod(now);
        const commitment = config.providers[input.provider].monthlyCommitmentUsd;
        if (commitment > 0 && !rows.some((r) => r.provider === input.provider && r.period === period && r.kind === "commitment")) {
          rows.push({ id: randomUUID(), provider: input.provider, period, kind: "commitment", status: "settled", reserved: 0, actual: commitment, estimated: commitment, units: 0 });
        }
        // Yield once, as a real round-trip would, so concurrent callers interleave.
        await Promise.resolve();
        const summary = summarize(config, period, live(period));
        const mine = summary.byProvider[input.provider];
        const estimate = estimateChargeUsd(config, input.provider, input.units, mine?.unitsUsed ?? 0);
        checkReservation({
          config,
          provider: input.provider,
          estimateUsd: estimate,
          committedGlobalUsd: summary.committedUsd,
          committedProviderUsd: (mine?.settledUsd ?? 0) + (mine?.reservedUsd ?? 0) + (mine?.commitmentUsd ?? 0),
        });
        const id = randomUUID();
        rows.push({ id, provider: input.provider, period, kind: "reservation", status: "reserved", reserved: estimate, actual: null, estimated: estimate, units: input.units });
        return { id, provider: input.provider, period, estimatedUsd: estimate };
      });
    },
    async settle(id, actual) {
      const row = rows.find((r) => r.id === id && r.status === "reserved");
      if (row) Object.assign(row, { status: "settled", actual: actual.actualUsd, units: actual.units });
    },
    async release(id) {
      const row = rows.find((r) => r.id === id && r.status === "reserved");
      if (row) row.status = "released";
    },
    async summary(period) {
      return summarize(config, period, live(period));
    },
  };
}

/** What an adapter is handed: reserve before each billable unit, settle after. */
export type SpendGate = {
  readonly paid: boolean;
  reserve(units: number): Promise<Reservation | null>;
  settle(reservation: Reservation | null, actual: { units: number; providerReportedUsd?: number }): Promise<number>;
  release(reservation: Reservation | null, note?: string): Promise<void>;
  /** Total charged (settled) through this gate, for the sync result. */
  readonly chargedUsd: number;
};

export function createSpendGate(params: {
  ledger: SpendLedger | null;
  config: RedditSourcesConfig;
  provider: RedditSourceId;
  operation: string;
}): SpendGate {
  const settings = params.config.providers[params.provider];
  let charged = 0;
  if (!settings.paid || params.provider === "mindcase") {
    // Mindcase keeps its own ledger (mindcase_usage_events); free providers none.
    return {
      paid: false,
      async reserve() { return null; },
      async settle() { return 0; },
      async release() {},
      get chargedUsd() { return 0; },
    };
  }
  const ledger = params.ledger;
  return {
    paid: true,
    async reserve(units) {
      if (!ledger) throw new BudgetExceededError("disabled", "No budget ledger is wired; refusing to send a paid request.");
      return ledger.reserve({ provider: params.provider, operation: params.operation, units });
    },
    async settle(reservation, actual) {
      if (!reservation || !ledger) return 0;
      const reported = actual.providerReportedUsd;
      // No reported charge: the reservation's estimate stands, labeled as such.
      const value = reported !== undefined ? reported : reservation.estimatedUsd;
      await ledger.settle(reservation.id, {
        actualUsd: value,
        basis: reported !== undefined ? "provider_reported" : "estimated",
        units: actual.units,
      });
      charged += value;
      return value;
    },
    async release(reservation, note) {
      if (reservation && ledger) await ledger.release(reservation.id, note);
    },
    get chargedUsd() { return charged; },
  };
}
