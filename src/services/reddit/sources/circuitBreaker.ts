/**
 * THE CIRCUIT BREAKER, as pure functions over the durable cursor row.
 *
 *   CLOSED     the provider serves normally; failures are counted.
 *   OPEN       excluded until `cooldownUntil`. Entered after `failureThreshold`
 *              consecutive failures, a 429 with Retry-After, or a failure that
 *              cannot fix itself soon (auth, credits, budget).
 *   HALF_OPEN  the cooldown has expired: ONE limited probe per tick is allowed.
 *              It closes only after `recoverySuccesses` consecutive VALID probes
 *              (fresh content, sane pagination) — an HTTP 200 alone is not
 *              recovery. A failed probe re-opens with a doubled cooldown.
 *
 * The state lives on `reddit_ingestion_cursors` (circuit_state,
 * consecutive_failures, consecutive_successes, cooldown_until, last_error_code)
 * rather than in memory, so a crash-looping worker cannot forget that a provider
 * is down and re-authorize requests — or paid spend — on every boot.
 */

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

/** Classified failure causes. Stored in `last_error_code`. */
export type FailureKind =
  | "rate_limit"
  | "server"
  | "timeout"
  | "network"
  | "redirect_loop"
  | "auth"
  | "client"
  | "upstream_validation"
  | "invalid_response"
  | "invalid_pagination"
  | "stale_data"
  | "incomplete_coverage"
  | "credits_exhausted"
  | "budget_exhausted"
  | "not_configured"
  | "persistence"
  | "unknown";

export type CircuitRow = {
  circuitState: string | null;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  cooldownUntil: Date | null;
};

export type CircuitPolicy = {
  failureThreshold: number;
  cooldownMs: number;
  maxCooldownMs: number;
  recoverySuccesses: number;
};

export type CircuitUpdate = {
  circuitState: CircuitState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  cooldownUntil: Date | null;
};

/** Failures that will not clear by waiting a few minutes: wait the maximum. */
const LONG_COOLDOWN: ReadonlySet<FailureKind> = new Set([
  "auth",
  "credits_exhausted",
  "budget_exhausted",
  "not_configured",
]);

/** A local fault, not the provider's: it must not open the provider's circuit. */
const NOT_PROVIDER_FAULT: ReadonlySet<FailureKind> = new Set(["persistence"]);

function normalizeState(value: string | null): CircuitState {
  return value === "OPEN" || value === "HALF_OPEN" ? value : "CLOSED";
}

/**
 * The state as of `now`. An OPEN circuit whose cooldown has passed is
 * HALF_OPEN. A legacy row (written before circuit_state existed) that carries a
 * future cooldown is OPEN — that is how the previous bench was recorded.
 */
export function effectiveState(row: CircuitRow, now: Date): CircuitState {
  const state = normalizeState(row.circuitState);
  const cooling = row.cooldownUntil !== null && row.cooldownUntil.getTime() > now.getTime();
  if (cooling) return "OPEN";
  if (state === "OPEN") return "HALF_OPEN";
  if (state === "CLOSED" && row.cooldownUntil !== null && row.consecutiveFailures > 0) {
    // Legacy bench that has expired: probe before trusting it again.
    return "HALF_OPEN";
  }
  return state;
}

/**
 * Exponential cooldown: base × 2^(failures − threshold), capped, plus up to 20%
 * jitter so providers benched together are not all probed in the same second.
 */
export function cooldownForFailures(
  failures: number,
  policy: CircuitPolicy,
  random: () => number = Math.random,
): number {
  const steps = Math.max(0, failures - policy.failureThreshold);
  const base = Math.min(policy.maxCooldownMs, policy.cooldownMs * 2 ** Math.min(steps, 20));
  const jitter = 1 + Math.max(0, Math.min(1, random())) * 0.2;
  return Math.min(policy.maxCooldownMs, Math.round(base * jitter));
}

export function onFailure(
  row: CircuitRow,
  failure: { kind: FailureKind; retryAfterSeconds?: number },
  policy: CircuitPolicy,
  now: Date,
  random: () => number = Math.random,
): CircuitUpdate {
  const state = effectiveState(row, now);

  if (NOT_PROVIDER_FAULT.has(failure.kind)) {
    // The provider answered; our write failed. Count nothing against it.
    return {
      circuitState: state,
      consecutiveFailures: row.consecutiveFailures,
      consecutiveSuccesses: row.consecutiveSuccesses,
      cooldownUntil: row.cooldownUntil,
    };
  }

  const failures = row.consecutiveFailures + 1;
  const retryAfterMs =
    failure.retryAfterSeconds !== undefined ? Math.max(0, failure.retryAfterSeconds) * 1000 : 0;

  const opens =
    state === "HALF_OPEN" ||
    failures >= policy.failureThreshold ||
    LONG_COOLDOWN.has(failure.kind) ||
    retryAfterMs > 0;

  if (!opens) {
    return {
      circuitState: "CLOSED",
      consecutiveFailures: failures,
      consecutiveSuccesses: 0,
      cooldownUntil: null,
    };
  }

  let cooldown = LONG_COOLDOWN.has(failure.kind)
    ? policy.maxCooldownMs
    : cooldownForFailures(Math.max(failures, policy.failureThreshold), policy, random);
  // Retry-After is a floor, never shortened — but capped by our own maximum so
  // an absurd header cannot bench a provider for a week.
  if (retryAfterMs > 0) cooldown = Math.max(cooldown, Math.min(retryAfterMs, policy.maxCooldownMs));

  return {
    circuitState: "OPEN",
    consecutiveFailures: failures,
    consecutiveSuccesses: 0,
    cooldownUntil: new Date(now.getTime() + cooldown),
  };
}

/**
 * A successful cycle. `validForRecovery` says whether the response proves the
 * provider is genuinely serving current data (see `assessRecovery`); only such
 * a cycle advances a HALF_OPEN circuit toward CLOSED.
 */
export function onSuccess(
  row: CircuitRow,
  outcome: { validForRecovery: boolean },
  policy: CircuitPolicy,
  now: Date,
): CircuitUpdate {
  const state = effectiveState(row, now);
  if (state !== "HALF_OPEN") {
    return { circuitState: "CLOSED", consecutiveFailures: 0, consecutiveSuccesses: 0, cooldownUntil: null };
  }
  if (!outcome.validForRecovery) {
    // Answered, but proved nothing (empty or outdated). Stay half-open and wait
    // one base cooldown before the next probe rather than probing every tick.
    return {
      circuitState: "OPEN",
      consecutiveFailures: row.consecutiveFailures,
      consecutiveSuccesses: row.consecutiveSuccesses,
      cooldownUntil: new Date(now.getTime() + policy.cooldownMs),
    };
  }
  const successes = row.consecutiveSuccesses + 1;
  if (successes >= policy.recoverySuccesses) {
    return { circuitState: "CLOSED", consecutiveFailures: 0, consecutiveSuccesses: 0, cooldownUntil: null };
  }
  return {
    circuitState: "HALF_OPEN",
    consecutiveFailures: row.consecutiveFailures,
    consecutiveSuccesses: successes,
    cooldownUntil: null,
  };
}

/**
 * Does this response prove the provider is serving CURRENT data?
 *
 * Not "did it return 200". The 2026-12-21 Arctic Shift responses were 200 with
 * zero rows while the archive held nothing after 12-17. Valid recovery needs
 * rows whose newest publication time is recent, or a measured archive lag
 * within bounds, and a pagination position that did not go backwards.
 */
export function assessRecovery(params: {
  itemCount: number;
  newestSeenAt: Date | null;
  lagSeconds: number | null;
  maxLagSeconds: number;
  staleAfterMs: number;
  paginationValid: boolean;
  now: Date;
  /**
   * An ascending archive returning a FULL page of rows after an outage is
   * working through its backlog: the rows are old because the window is, not
   * because the archive is. Judging that page by the age of its newest row
   * would re-open the circuit on every catch-up page and stall recovery.
   */
  catchingUp?: boolean;
}): { valid: boolean; reason: string } {
  if (!params.paginationValid) return { valid: false, reason: "invalid pagination" };
  if (params.itemCount === 0 || !params.newestSeenAt) return { valid: false, reason: "no rows returned" };
  if (params.catchingUp) return { valid: true, reason: "full page while catching up" };
  const age = params.now.getTime() - params.newestSeenAt.getTime();
  if (age > params.staleAfterMs) {
    return { valid: false, reason: `newest row is ${Math.round(age / 60_000)} min old` };
  }
  if (params.lagSeconds !== null && params.lagSeconds > params.maxLagSeconds) {
    return { valid: false, reason: `archive lag ${params.lagSeconds}s` };
  }
  return { valid: true, reason: "fresh rows" };
}

/**
 * Is a successful but EMPTY response evidence of an outdated provider?
 *
 * An empty page is legitimate on a quiet hour. It becomes a failure only when
 * this provider's own newest stored position is older than the staleness
 * limit — i.e. it has produced nothing at all for longer than the community is
 * ever quiet. Without a known position there is no evidence either way.
 */
export function emptyResponseIsStale(params: {
  itemCount: number;
  lastPositionAt: Date | null;
  staleAfterMs: number;
  now: Date;
}): boolean {
  if (params.itemCount > 0 || !params.lastPositionAt) return false;
  return params.now.getTime() - params.lastPositionAt.getTime() > params.staleAfterMs;
}

/** Map a thrown provider error onto a FailureKind. */
export function classifyFailure(error: unknown): { kind: FailureKind; retryAfterSeconds?: number } {
  const e = error as {
    kind?: string;
    status?: number;
    retryAfterSeconds?: number;
    name?: string;
    failureKind?: FailureKind;
    message?: string;
  };
  if (e && typeof e.failureKind === "string") {
    return { kind: e.failureKind, ...(e.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.retryAfterSeconds } : {}) };
  }
  const status = typeof e?.status === "number" ? e.status : undefined;
  const retry = typeof e?.retryAfterSeconds === "number" ? { retryAfterSeconds: e.retryAfterSeconds } : {};
  if (status === 401 || status === 403) return { kind: "auth" };
  if (status === 402) return { kind: "credits_exhausted" };
  switch (e?.kind) {
    case "rate_limit":
      return { kind: "rate_limit", ...retry };
    case "server":
      return { kind: "server" };
    case "timeout":
      return { kind: "timeout" };
    case "network":
      return /redirect/i.test(e.message ?? "") ? { kind: "redirect_loop" } : { kind: "network" };
    case "redirect_loop":
      return { kind: "redirect_loop" };
    case "client":
      return { kind: "client" };
    case "upstream_validation":
      return { kind: "upstream_validation" };
    case "invalid_response":
      return { kind: "invalid_response" };
    case "not_configured":
      return { kind: "not_configured" };
    default:
      break;
  }
  if (e?.name === "BudgetExceededError") return { kind: "budget_exhausted" };
  return { kind: "unknown" };
}
