import { randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";

import { prisma } from "../../../lib/prisma.js";
import { REDDIT_SOURCE_CATALOG, type RedditSourceId } from "./catalog.js";
import { classifyFailure } from "./circuitBreaker.js";
import { configurationBlocker, type RedditSourcesConfig } from "./sourceConfig.js";

/**
 * THE SHARED MONTHLY BUDGET AND THE PREPAID CREDITS OF PAID REDDIT PROVIDERS.
 *
 * One budget for FetchLayer + SocialTap + ScrapeCreators together (target
 * REDDIT_MONTHLY_TARGET_USD, hard maximum REDDIT_MONTHLY_BUDGET_USD), with an
 * optional per-provider cap inside it. The period is the UTC calendar month.
 *
 * All three are CREDIT-FUNDED (catalog `creditFunded`): a request is only
 * possible against credits already bought (prepaid packs / top-ups) or units a
 * subscription includes. So a reservation must pass BOTH checks:
 *
 *   activation  REDDIT_PAID_PROVIDERS_ENABLED and the provider's own flag;
 *   USD         global max, provider cap, subscription commitments, outstanding
 *               reservations and settled consumption this month;
 *   credits     included units left this month, then prepaid credits left:
 *               <P>_PREPAID_CREDITS as read on the provider dashboard at
 *               <P>_PREPAID_CREDITS_AS_OF, minus every unit the ledger recorded
 *               after that instant (reserved, settled, written down). Persisted:
 *               a worker restart cannot reset it.
 *
 *   reserve  BEFORE a paid request: the maximum units/charge are written as a
 *            `reserved` row inside one transaction holding an advisory lock, so
 *            concurrent workers serialize and cannot overdraw credits or budget.
 *   settle   AFTER: the units the provider reported (pagesScraped,
 *            credits_charged) replace the reservation; basis `provider_units`.
 *   fail     a request that errored. Definite HTTP error answer and the docs say
 *            failures are free → released. Otherwise (timeout, network, a 200
 *            that did not parse, or docs silent) → settled at the reserved
 *            maximum, basis `uncertain`: an unknown outcome is assumed billed.
 *   reconcile  the provider's own remaining-credit figure (SocialTap,
 *            ScrapeCreators) or a 402 "insufficient credits": when the provider
 *            has fewer credits than the ledger thinks, an `adjustment` row
 *            writes the difference down. Never raised automatically.
 *
 * Nothing here buys credits or renews a subscription: when credits run out the
 * provider is simply ineligible and the router moves to the next one.
 *
 * Thresholds: 70% warning, 90% critical, 100% blocks every paid request. Free
 * providers never touch this ledger.
 */

export class BudgetExceededError extends Error {
  readonly failureKind: "budget_exhausted" | "credits_exhausted";
  constructor(
    readonly scope: "global" | "provider" | "disabled" | "credits",
    message: string,
  ) {
    super(message);
    this.name = "BudgetExceededError";
    this.failureKind = scope === "credits" ? "credits_exhausted" : "budget_exhausted";
  }
}

export type BudgetLevel = "ok" | "warning" | "critical" | "blocked";

export type ProviderSpend = {
  settledUsd: number;
  reservedUsd: number;
  commitmentUsd: number;
  unitsUsed: number;
  /** Units this month that were covered by a subscription's included units. */
  includedUnitsUsed: number;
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

export type CreditBalance = {
  provider: RedditSourceId;
  creditFunded: boolean;
  /** Balance the operator declared, and when it was read. */
  declared: number;
  asOf: string | null;
  /** Credit units recorded since `asOf`: settled + written down, and still reserved. */
  consumed: number;
  reserved: number;
  remaining: number;
  /** Subscription units still unused this month. */
  includedLeft: number;
};

export type Reservation = {
  id: string;
  provider: RedditSourceId;
  period: string;
  estimatedUsd: number;
  units: number;
  /** Of `units`, how many draw on prepaid credits (the rest: included units). */
  creditUnits: number;
};

export type ReserveInput = {
  provider: RedditSourceId;
  operation: string;
  units: number;
  now?: Date;
};

export type SettleBasis = "estimated" | "provider_reported" | "provider_units" | "uncertain";

export interface SpendLedger {
  reserve(input: ReserveInput): Promise<Reservation>;
  settle(id: string, actual: { actualUsd: number; basis: SettleBasis; units: number }): Promise<void>;
  release(id: string, note?: string): Promise<void>;
  summary(period: string): Promise<BudgetSummary>;
  credits(provider: RedditSourceId, now?: Date): Promise<CreditBalance>;
  /** Write credits down to the provider's own figure; returns units written down. */
  reconcile(input: { provider: RedditSourceId; providerRemaining: number; note: string; now?: Date }): Promise<number>;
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
  includedUnitsUsedThisPeriod: number,
): number {
  const p = config.providers[provider];
  if (!p.paid) return 0;
  const freeLeft = Math.max(0, p.includedUnits - includedUnitsUsedThisPeriod);
  const billable = Math.max(0, units - freeLeft);
  return Number((billable * p.unitPriceUsd).toFixed(6));
}

/**
 * THE CREDIT CHECK, pure. Splits `units` into included units and prepaid
 * credits, and throws when a credit-funded provider cannot cover them.
 */
export function checkCredits(params: {
  provider: RedditSourceId;
  units: number;
  creditFunded: boolean;
  includedLeft: number;
  prepaidRemaining: number;
}): { creditUnits: number; includedUnits: number } {
  const includedUnits = Math.min(params.units, Math.max(0, params.includedLeft));
  const creditUnits = params.units - includedUnits;
  if (params.creditFunded && creditUnits > params.prepaidRemaining + 1e-9) {
    throw new BudgetExceededError(
      "credits",
      `${params.provider} prepaid credits exhausted: ${creditUnits} needed, ${Math.max(0, params.prepaidRemaining)} left ` +
        `(no automatic purchase; add credits on the provider and update <P>_PREPAID_CREDITS/_AS_OF).`,
    );
  }
  return { creditUnits, includedUnits };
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
  // Activation: enabled, credentials present, credits declared and anchored.
  const blocker = configurationBlocker(config, provider);
  if (blocker) {
    throw new BudgetExceededError("disabled", `${provider} is not activated (${blocker}); refusing to reserve.`);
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

type LedgerRow = {
  provider: string;
  kind: string;
  status: string;
  reserved: number;
  actual: number | null;
  estimated: number;
  units: number;
  credit_units: number;
  created_at: Date;
};

function summarize(config: RedditSourcesConfig, period: string, rows: LedgerRow[]): BudgetSummary {
  const byProvider: Partial<Record<RedditSourceId, ProviderSpend>> = {};
  let committed = 0;
  for (const row of rows) {
    const id = row.provider as RedditSourceId;
    const spend = (byProvider[id] ??= { settledUsd: 0, reservedUsd: 0, commitmentUsd: 0, unitsUsed: 0, includedUnitsUsed: 0 });
    if (row.kind === "commitment" || row.kind === "prepaid_purchase") {
      spend.commitmentUsd += row.actual ?? row.estimated;
      committed += row.actual ?? row.estimated;
    } else if (row.status === "reserved") {
      spend.reservedUsd += row.reserved;
      spend.unitsUsed += row.units;
      spend.includedUnitsUsed += Math.max(0, row.units - row.credit_units);
      committed += row.reserved;
    } else if (row.status === "settled") {
      const value = row.actual ?? row.estimated;
      spend.settledUsd += value;
      spend.unitsUsed += row.units;
      spend.includedUnitsUsed += Math.max(0, row.units - row.credit_units);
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
      "Settled rows use provider-reported units at the configured unit price (basis provider_units), the reserved maximum when the outcome is uncertain, or the documented price (estimate). Not an invoice.",
  };
}

/** Credit units recorded for one provider since the declared balance's instant. Pure. */
function creditBalance(
  config: RedditSourcesConfig,
  provider: RedditSourceId,
  rowsSinceAsOf: LedgerRow[],
  includedUnitsUsedThisPeriod: number,
): CreditBalance {
  const p = config.providers[provider];
  let consumed = 0;
  let reserved = 0;
  for (const row of rowsSinceAsOf) {
    if (row.kind !== "reservation" && row.kind !== "adjustment") continue;
    if (row.status === "reserved") reserved += row.credit_units;
    else if (row.status === "settled") consumed += row.credit_units;
  }
  const declared = p.prepaidCreditsAsOf ? p.prepaidCredits : 0;
  return {
    provider,
    creditFunded: p.creditFunded,
    declared,
    asOf: p.prepaidCreditsAsOf?.toISOString() ?? null,
    consumed,
    reserved,
    remaining: Math.max(0, declared - consumed - reserved),
    includedLeft: Math.max(0, p.includedUnits - includedUnitsUsedThisPeriod),
  };
}

/** The production ledger, in PostgreSQL. */
export function createPrismaSpendLedger(config: RedditSourcesConfig): SpendLedger {
  const LOCK_KEY = 74_031_229; // arbitrary, constant: "the reddit paid budget"
  type Tx = { $queryRaw: typeof prisma.$queryRaw };

  const select = Prisma.sql`
      SELECT provider, kind, status,
             reserved_usd::float8 AS reserved,
             actual_usd::float8   AS actual,
             estimated_usd::float8 AS estimated,
             units, credit_units, created_at
        FROM reddit_provider_spend`;
  const rowsFor = (tx: Tx, period: string) =>
    tx.$queryRaw<LedgerRow[]>(Prisma.sql`${select} WHERE period = ${period} AND status <> 'released'`);
  const creditRowsFor = (tx: Tx, provider: RedditSourceId) => {
    const asOf = config.providers[provider].prepaidCreditsAsOf;
    if (!asOf) return Promise.resolve([] as LedgerRow[]);
    return tx.$queryRaw<LedgerRow[]>(Prisma.sql`
      ${select} WHERE provider = ${provider} AND status <> 'released' AND created_at >= ${asOf}`);
  };
  async function balanceIn(tx: Tx, provider: RedditSourceId, now: Date): Promise<CreditBalance> {
    const summary = summarize(config, budgetPeriod(now), await rowsFor(tx, budgetPeriod(now)));
    return creditBalance(config, provider, await creditRowsFor(tx, provider), summary.byProvider[provider]?.includedUnitsUsed ?? 0);
  }

  return {
    async reserve(input) {
      const now = input.now ?? new Date();
      const period = budgetPeriod(now);
      const id = randomUUID();
      const settings = config.providers[input.provider];
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
        // Commitments first, idempotently, so a subscription counts from the
        // first paid request of the month even if nobody recorded it by hand.
        if (settings.monthlyCommitmentUsd > 0 && config.paidProvidersEnabled && settings.enabled) {
          await tx.$executeRaw`
            INSERT INTO reddit_provider_spend (provider, period, kind, status, estimated_usd, actual_usd, basis, note)
            VALUES (${input.provider}, ${period}, 'commitment', 'settled', ${settings.monthlyCommitmentUsd}, ${settings.monthlyCommitmentUsd}, 'estimated',
                    'Configured monthly commitment')
            ON CONFLICT (provider, period) WHERE kind = 'commitment' DO NOTHING`;
        }
        const summary = summarize(config, period, await rowsFor(tx, period));
        const mine = summary.byProvider[input.provider];
        const estimate = estimateChargeUsd(config, input.provider, input.units, mine?.includedUnitsUsed ?? 0);
        checkReservation({
          config,
          provider: input.provider,
          estimateUsd: estimate,
          committedGlobalUsd: summary.committedUsd,
          committedProviderUsd: (mine?.settledUsd ?? 0) + (mine?.reservedUsd ?? 0) + (mine?.commitmentUsd ?? 0),
        });
        const balance = creditBalance(config, input.provider, await creditRowsFor(tx, input.provider), mine?.includedUnitsUsed ?? 0);
        const split = checkCredits({
          provider: input.provider,
          units: input.units,
          creditFunded: settings.creditFunded,
          includedLeft: balance.includedLeft,
          prepaidRemaining: balance.remaining,
        });
        await tx.$executeRaw`
          INSERT INTO reddit_provider_spend (id, provider, period, kind, status, operation, reserved_usd, estimated_usd, units, credit_units)
          VALUES (${id}::uuid, ${input.provider}, ${period}, 'reservation', 'reserved', ${input.operation},
                  ${estimate}, ${estimate}, ${input.units}, ${split.creditUnits})`;
        return { id, provider: input.provider, period, estimatedUsd: estimate, units: input.units, creditUnits: split.creditUnits };
      }, { timeout: 15_000 });
    },
    async settle(id, actual) {
      // The included/credit split fixed at reservation stands; any unit beyond
      // the reservation is drawn from prepaid credits (conservative).
      await prisma.$executeRaw`
        UPDATE reddit_provider_spend
           SET status = 'settled', actual_usd = ${actual.actualUsd}, basis = ${actual.basis},
               credit_units = GREATEST(0, ${actual.units}::int - (units - credit_units)),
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
    async credits(provider, now = new Date()) {
      return balanceIn(prisma, provider, now);
    },
    async reconcile(input) {
      const now = input.now ?? new Date();
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
        const balance = await balanceIn(tx, input.provider, now);
        const writeDown = Math.floor(balance.remaining - Math.max(0, input.providerRemaining));
        if (!balance.asOf || writeDown <= 0) return 0;
        const usd = Number((writeDown * config.providers[input.provider].unitPriceUsd).toFixed(6));
        await tx.$executeRaw`
          INSERT INTO reddit_provider_spend (provider, period, kind, status, estimated_usd, actual_usd, basis, units, credit_units, note)
          VALUES (${input.provider}, ${budgetPeriod(now)}, 'adjustment', 'settled', ${usd}, ${usd}, 'provider_reported',
                  ${writeDown}, ${writeDown}, ${input.note.slice(0, 300)})`;
        return writeDown;
      }, { timeout: 15_000 });
    },
  };
}

type MemoryRow = LedgerRow & { id: string; period: string };

/**
 * The same ledger in memory, with the same serialization guarantee (a promise
 * chain plays the advisory lock). For tests and for dry-run cost planning.
 */
export function createMemorySpendLedger(config: RedditSourcesConfig): SpendLedger & { rows: MemoryRow[] } {
  const rows: MemoryRow[] = [];
  let lock: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  };
  const live = (period: string) => rows.filter((r) => r.period === period && r.status !== "released");
  const sinceAsOf = (provider: RedditSourceId) => {
    const asOf = config.providers[provider].prepaidCreditsAsOf;
    return asOf ? rows.filter((r) => r.provider === provider && r.status !== "released" && r.created_at >= asOf) : [];
  };
  const balance = (provider: RedditSourceId, now: Date) => {
    const mine = summarize(config, budgetPeriod(now), live(budgetPeriod(now))).byProvider[provider];
    return creditBalance(config, provider, sinceAsOf(provider), mine?.includedUnitsUsed ?? 0);
  };
  const push = (r: Omit<MemoryRow, "id" | "created_at"> & { created_at?: Date }) => {
    const row: MemoryRow = { id: randomUUID(), created_at: new Date(), ...r } as MemoryRow;
    rows.push(row);
    return row;
  };

  return {
    rows,
    reserve(input) {
      return serialized(async () => {
        const now = input.now ?? new Date();
        const period = budgetPeriod(now);
        const settings = config.providers[input.provider];
        if (
          settings.monthlyCommitmentUsd > 0 && config.paidProvidersEnabled && settings.enabled &&
          !rows.some((r) => r.provider === input.provider && r.period === period && r.kind === "commitment")
        ) {
          push({ provider: input.provider, period, kind: "commitment", status: "settled", reserved: 0, actual: settings.monthlyCommitmentUsd, estimated: settings.monthlyCommitmentUsd, units: 0, credit_units: 0, created_at: now });
        }
        // Yield once, as a real round-trip would, so concurrent callers interleave.
        await Promise.resolve();
        const summary = summarize(config, period, live(period));
        const mine = summary.byProvider[input.provider];
        const estimate = estimateChargeUsd(config, input.provider, input.units, mine?.includedUnitsUsed ?? 0);
        checkReservation({
          config,
          provider: input.provider,
          estimateUsd: estimate,
          committedGlobalUsd: summary.committedUsd,
          committedProviderUsd: (mine?.settledUsd ?? 0) + (mine?.reservedUsd ?? 0) + (mine?.commitmentUsd ?? 0),
        });
        const b = balance(input.provider, now);
        const split = checkCredits({
          provider: input.provider,
          units: input.units,
          creditFunded: settings.creditFunded,
          includedLeft: b.includedLeft,
          prepaidRemaining: b.remaining,
        });
        const row = push({ provider: input.provider, period, kind: "reservation", status: "reserved", reserved: estimate, actual: null, estimated: estimate, units: input.units, credit_units: split.creditUnits, created_at: now });
        return { id: row.id, provider: input.provider, period, estimatedUsd: estimate, units: input.units, creditUnits: split.creditUnits };
      });
    },
    async settle(id, actual) {
      const row = rows.find((r) => r.id === id && r.status === "reserved");
      if (!row) return;
      const included = row.units - row.credit_units;
      Object.assign(row, {
        status: "settled",
        actual: actual.actualUsd,
        credit_units: Math.max(0, actual.units - included),
        units: actual.units,
      });
    },
    async release(id) {
      const row = rows.find((r) => r.id === id && r.status === "reserved");
      if (row) row.status = "released";
    },
    async summary(period) {
      return summarize(config, period, live(period));
    },
    async credits(provider, now = new Date()) {
      return balance(provider, now);
    },
    reconcile(input) {
      return serialized(async () => {
        const now = input.now ?? new Date();
        const b = balance(input.provider, now);
        const writeDown = Math.floor(b.remaining - Math.max(0, input.providerRemaining));
        if (!b.asOf || writeDown <= 0) return 0;
        const usd = Number((writeDown * config.providers[input.provider].unitPriceUsd).toFixed(6));
        push({ provider: input.provider, period: budgetPeriod(now), kind: "adjustment", status: "settled", reserved: 0, actual: usd, estimated: usd, units: writeDown, credit_units: writeDown, created_at: now });
        return writeDown;
      });
    },
  };
}

/** What an adapter is handed: reserve before each billable unit, settle after. */
export type SpendGate = {
  readonly paid: boolean;
  reserve(units: number): Promise<Reservation | null>;
  settle(
    reservation: Reservation | null,
    actual: { units: number; providerReportedUsd?: number; providerRemainingCredits?: number },
  ): Promise<number>;
  /** A request that errored: release, or settle conservatively when unsure. */
  fail(reservation: Reservation | null, error: unknown): Promise<number>;
  release(reservation: Reservation | null, note?: string): Promise<void>;
  /** Total charged (settled) through this gate, for the sync result. */
  readonly chargedUsd: number;
};

/** Failure kinds that prove the provider answered with an HTTP error status. */
const DEFINITE_HTTP_ERROR = new Set(["server", "rate_limit", "auth", "client"]);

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
      async fail() { return 0; },
      async release() {},
      get chargedUsd() { return 0; },
    };
  }
  const ledger = params.ledger;
  const failedBilled = (() => {
    const billing = REDDIT_SOURCE_CATALOG[params.provider].billing;
    return billing.kind === "free" ? false : billing.failedRequestsBilled;
  })();
  const reconcile = async (remaining: number, note: string) => {
    if (!ledger) return;
    await ledger.reconcile({ provider: params.provider, providerRemaining: remaining, note }).catch(() => 0);
  };

  return {
    paid: true,
    async reserve(units) {
      if (!ledger) throw new BudgetExceededError("disabled", "No budget ledger is wired; refusing to send a paid request.");
      return ledger.reserve({ provider: params.provider, operation: params.operation, units });
    },
    async settle(reservation, actual) {
      if (!reservation || !ledger) return 0;
      const reported = actual.providerReportedUsd;
      // Provider-reported units at the configured price; included units cost 0.
      const includedPart = reservation.units - reservation.creditUnits;
      const creditPart = Math.max(0, actual.units - includedPart);
      const value = reported !== undefined ? reported : Number((creditPart * settings.unitPriceUsd).toFixed(6));
      await ledger.settle(reservation.id, {
        actualUsd: value,
        basis: reported !== undefined ? "provider_reported" : "provider_units",
        units: actual.units,
      });
      charged += value;
      if (actual.providerRemainingCredits !== undefined) {
        await reconcile(actual.providerRemainingCredits, "provider-reported remaining credits");
      }
      return value;
    },
    async fail(reservation, error) {
      if (!reservation || !ledger) return 0;
      const kind = classifyFailure(error).kind;
      const message = error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
      if (kind === "credits_exhausted") {
        // The provider refused for lack of credits: not billed, and our balance
        // is wrong — write it down to zero so no worker tries again.
        await ledger.release(reservation.id, message);
        await reconcile(0, `provider reported insufficient credits: ${message}`);
        return 0;
      }
      if (DEFINITE_HTTP_ERROR.has(kind) && !failedBilled) {
        await ledger.release(reservation.id, message);
        return 0;
      }
      // Timeout, network, unparseable 200, or the docs do not promise failures
      // are free: assume the reserved maximum was billed.
      await ledger.settle(reservation.id, { actualUsd: reservation.estimatedUsd, basis: "uncertain", units: reservation.units });
      charged += reservation.estimatedUsd;
      return reservation.estimatedUsd;
    },
    async release(reservation, note) {
      if (reservation && ledger) await ledger.release(reservation.id, note);
    },
    get chargedUsd() { return charged; },
  };
}
