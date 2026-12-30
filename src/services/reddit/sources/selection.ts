import type { RedditSourceId } from "./catalog.js";
import { effectiveState, type CircuitRow, type CircuitState } from "./circuitBreaker.js";

/**
 * WHICH PROVIDER SERVES A STREAM THIS TICK — the pure rule.
 *
 * Walks the configured priority list once, highest first:
 *   - a provider that is not eligible (capability, contract, configuration,
 *     budget) is skipped with its reason;
 *   - the first CLOSED eligible provider SERVES;
 *   - the first HALF_OPEN eligible provider ABOVE it is PROBED (failback), or —
 *     when nothing is CLOSED — probed alone (recovery);
 *   - an OPEN provider is skipped until its cooldown passes.
 *
 * At most two upstreams are contacted per stream per tick (one serving, one
 * bounded probe), never "all of them". When nothing can serve or be probed the
 * decision is PAUSED and the API keeps serving what is already stored.
 */

export type ProviderView = {
  id: RedditSourceId;
  /** Null when eligible; otherwise why not (capability, contract, config, budget). */
  blocker: string | null;
  circuit: CircuitRow;
};

export type SkippedProvider = { id: RedditSourceId; reason: string; retryAt?: string };

export type StreamDecision = {
  serve: RedditSourceId | null;
  probe: RedditSourceId | null;
  /** The state each provider was in when the decision was made. */
  states: { id: RedditSourceId; state: CircuitState | "INELIGIBLE" }[];
  skipped: SkippedProvider[];
  paused: boolean;
  /** Earliest moment a skipped provider could be tried again. */
  retryAt?: string;
  reason: string;
};

export function selectStreamProviders(
  chain: readonly ProviderView[],
  options: { autoFailover: boolean; autoFailback: boolean },
  now: Date,
): StreamDecision {
  let serve: RedditSourceId | null = null;
  let probe: RedditSourceId | null = null;
  let firstEligibleSeen = false;
  const skipped: SkippedProvider[] = [];
  const states: StreamDecision["states"] = [];

  for (const view of chain) {
    if (view.blocker) {
      skipped.push({ id: view.id, reason: view.blocker });
      states.push({ id: view.id, state: "INELIGIBLE" });
      continue;
    }
    const state = effectiveState(view.circuit, now);
    states.push({ id: view.id, state });

    // Without automatic failover only the first eligible provider may ever run.
    if (!options.autoFailover && firstEligibleSeen) {
      skipped.push({ id: view.id, reason: "auto-failover-disabled" });
      continue;
    }
    firstEligibleSeen = true;

    if (serve) {
      skipped.push({ id: view.id, reason: "lower-priority" });
      continue;
    }

    if (state === "CLOSED") {
      serve = view.id;
      continue;
    }
    if (state === "HALF_OPEN") {
      if (probe === null) probe = view.id;
      else skipped.push({ id: view.id, reason: "half-open, another probe already scheduled" });
      continue;
    }
    skipped.push({
      id: view.id,
      reason: "circuit-open",
      ...(view.circuit.cooldownUntil ? { retryAt: view.circuit.cooldownUntil.toISOString() } : {}),
    });
  }

  // Failback is optional; recovery (nothing else can serve) is not.
  if (probe && serve && !options.autoFailback) {
    skipped.push({ id: probe, reason: "auto-failback-disabled" });
    probe = null;
  }

  const retryCandidates = skipped
    .map((s) => s.retryAt)
    .filter((v): v is string => typeof v === "string")
    .sort();
  const paused = serve === null && probe === null;

  return {
    serve,
    probe,
    states,
    skipped,
    paused,
    ...(paused && retryCandidates[0] ? { retryAt: retryCandidates[0] } : {}),
    reason: paused
      ? "no-eligible-provider"
      : probe && serve
        ? `serve ${serve}, failback probe ${probe}`
        : probe
          ? `recovery probe ${probe}`
          : `serve ${serve}`,
  };
}
