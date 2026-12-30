import {
  DEFAULT_REDDIT_PROVIDER_PRIORITY,
  REDDIT_SOURCE_CATALOG,
  isRedditSourceId,
  type RedditSourceId,
} from "./catalog.js";

/**
 * MULTI-PROVIDER REDDIT CONFIGURATION, parsed from one environment map.
 *
 * A pure builder over an explicit `source` map so tests never read the real
 * `.env`, plus a memoized accessor for the process. Reuses the existing knobs
 * where they already mean the same thing (ARCTIC_SHIFT_FAILURE_THRESHOLD,
 * ARCTIC_SHIFT_RECOVERY_PROBE_MINUTES, MINDCASE_*), so nothing is configured
 * twice. Credentials are recorded as PRESENT/ABSENT only — values never leave
 * `apiKeyFor`, and that is only called by the adapter that sends the header.
 *
 * ACTIVATION IS EXPLICIT. A provider runs only when its own `<P>_ENABLED` flag
 * is true; a paid one additionally needs REDDIT_PAID_PROVIDERS_ENABLED=true and
 * its key. A key on its own activates nothing, and a disabled provider with no
 * key never stops the process from starting.
 */

type EnvSource = Record<string, string | undefined>;

export class RedditSourcesConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedditSourcesConfigError";
  }
}

export type ProviderSettings = {
  id: RedditSourceId;
  /** Operator flag. */
  enabled: boolean;
  paid: boolean;
  /** A key is configured. Never the key itself. */
  credentialsPresent: boolean;
  /** USD per billable unit actually used for estimates (documented price unless overridden). */
  unitPriceUsd: number;
  /** Provider-specific monthly cap within the shared budget. */
  monthlyCapUsd: number;
  /** Fixed monthly subscription commitment that counts against the budget. */
  monthlyCommitmentUsd: number;
  /**
   * Prepaid credit balance the operator read from the provider's dashboard, and
   * WHEN (`<P>_PREPAID_CREDITS_AS_OF`). Consumption recorded in the ledger after
   * that instant is subtracted, so a restart never resets it. 0 = none.
   */
  prepaidCredits: number;
  prepaidCreditsAsOf: Date | null;
  /** Catalog: requests must be covered by credits/included units (no overage). */
  creditFunded: boolean;
  /** Billable units included in the monthly commitment (subscription plans). */
  includedUnits: number;
  baseUrl: string;
};

export type RedditSourcesConfig = {
  priority: RedditSourceId[];
  autoFailover: boolean;
  autoFailback: boolean;
  paidProvidersEnabled: boolean;
  threadCommentsFallbackEnabled: boolean;
  /** Most pages a newest-first (live) provider may walk per stream per tick. */
  livePagesPerSync: number;
  circuit: {
    failureThreshold: number;
    cooldownMs: number;
    maxCooldownMs: number;
    /** Successful HALF_OPEN probes required before a provider serves again. */
    recoverySuccesses: number;
    /** A healthy-looking provider whose newest item is older than this is "outdated". */
    staleAfterMs: number;
  };
  budget: {
    monthlyTargetUsd: number;
    monthlyMaxUsd: number;
    warnRatio: number;
    criticalRatio: number;
  };
  retention: {
    days: number;
    enabled: boolean;
    batchSize: number;
    maxBatches: number;
  };
  backfill: { enabled: boolean; paidEnabled: boolean };
  mindcaseAuthorized: boolean;
  providers: Record<RedditSourceId, ProviderSettings>;
  /** Entries dropped from REDDIT_PROVIDER_PRIORITY, with the reason. For the boot banner. */
  warnings: string[];
};

function raw(source: EnvSource, key: string): string | undefined {
  const v = source[key];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

function bool(source: EnvSource, key: string, fallback: boolean): boolean {
  const v = raw(source, key);
  if (v === undefined) return fallback;
  const lower = v.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  throw new RedditSourcesConfigError(`${key} must be true or false (got "${v}").`);
}

function isoDate(source: EnvSource, key: string): Date | null {
  const v = raw(source, key);
  if (v === undefined) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new RedditSourcesConfigError(`${key} must be an ISO-8601 timestamp (got "${v}").`);
  return new Date(t);
}

function num(source: EnvSource, key: string, fallback: number, min: number, max: number): number {
  const v = raw(source, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new RedditSourcesConfigError(`${key} must be a number (got "${v}").`);
  return Math.min(max, Math.max(min, n));
}

const KEY_VARS: Partial<Record<RedditSourceId, string>> = {
  fetchlayer: "FETCHLAYER_API_KEY",
  socialtap: "SOCIALTAP_API_KEY",
  scrapecreators: "SCRAPECREATORS_API_KEY",
  mindcase: "MINDCASE_API_KEY",
};

const BASE_URLS: Record<RedditSourceId, string> = {
  arctic_shift: "https://arctic-shift.photon-reddit.com",
  pullpush: "https://api.pullpush.io",
  fetchlayer: "https://api.fetchlayer.dev/reddit",
  socialtap: "https://socialtap.dev/v1/reddit",
  scrapecreators: "https://api.scrapecreators.com",
  mindcase: "https://api.mindcase.co/api/v1",
};

const PREFIX: Record<RedditSourceId, string> = {
  arctic_shift: "ARCTIC_SHIFT",
  pullpush: "PULLPUSH",
  fetchlayer: "FETCHLAYER",
  socialtap: "SOCIALTAP",
  scrapecreators: "SCRAPECREATORS",
  mindcase: "MINDCASE",
};

export function buildRedditSourcesConfig(source: EnvSource): RedditSourcesConfig {
  const warnings: string[] = [];
  const mindcaseAuthorized =
    bool(source, "MINDCASE_FALLBACK_ENABLED", false) && bool(source, "MINDCASE_SPENDING_APPROVED", false);

  const priorityRaw = raw(source, "REDDIT_PROVIDER_PRIORITY");
  const requested = priorityRaw
    ? priorityRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_REDDIT_PROVIDER_PRIORITY];

  const priority: RedditSourceId[] = [];
  for (const name of requested) {
    if (!isRedditSourceId(name)) {
      throw new RedditSourcesConfigError(
        `REDDIT_PROVIDER_PRIORITY contains unknown provider "${name}". Known: ${Object.keys(REDDIT_SOURCE_CATALOG).join(", ")}.`,
      );
    }
    if (priority.includes(name)) {
      throw new RedditSourcesConfigError(`REDDIT_PROVIDER_PRIORITY lists "${name}" twice.`);
    }
    // MINDCASE IS NEVER ACTIVATED AUTOMATICALLY. Listing it is not enough; both
    // explicit spending flags must also be true, or it is dropped here.
    if (name === "mindcase" && !mindcaseAuthorized) {
      warnings.push(
        "mindcase dropped from REDDIT_PROVIDER_PRIORITY: MINDCASE_FALLBACK_ENABLED and MINDCASE_SPENDING_APPROVED are not both true.",
      );
      continue;
    }
    priority.push(name);
  }
  if (priority.length === 0) {
    throw new RedditSourcesConfigError("REDDIT_PROVIDER_PRIORITY resolved to no provider.");
  }

  const globalMax = num(source, "REDDIT_MONTHLY_BUDGET_USD", 80, 0, 100_000);
  const providers = {} as Record<RedditSourceId, ProviderSettings>;
  for (const entry of Object.values(REDDIT_SOURCE_CATALOG)) {
    const p = PREFIX[entry.id];
    const keyVar = KEY_VARS[entry.id];
    const enabledDefault = entry.id === "arctic_shift";
    const enabled =
      entry.id === "arctic_shift"
        ? bool(source, "REDDIT_ENABLE_ARCTIC_SHIFT", true)
        : entry.id === "mindcase"
          ? mindcaseAuthorized
          : bool(source, `${p}_ENABLED`, enabledDefault);
    const documented = entry.billing.kind === "free" ? 0 : entry.billing.unitPriceUsd;
    providers[entry.id] = {
      id: entry.id,
      enabled,
      paid: entry.paid,
      credentialsPresent: keyVar ? raw(source, keyVar) !== undefined : true,
      unitPriceUsd: entry.paid ? num(source, `${p}_COST_PER_UNIT_USD`, documented, 0, 10) : 0,
      monthlyCapUsd: entry.paid ? num(source, `${p}_MONTHLY_CAP_USD`, globalMax, 0, 100_000) : 0,
      monthlyCommitmentUsd: entry.paid ? num(source, `${p}_MONTHLY_COMMITMENT_USD`, 0, 0, 100_000) : 0,
      prepaidCredits: entry.paid ? num(source, `${p}_PREPAID_CREDITS`, 0, 0, 1e9) : 0,
      prepaidCreditsAsOf: entry.paid ? isoDate(source, `${p}_PREPAID_CREDITS_AS_OF`) : null,
      creditFunded: entry.creditFunded === true,
      includedUnits: entry.paid ? num(source, `${p}_INCLUDED_UNITS`, 0, 0, 1e9) : 0,
      baseUrl: (raw(source, `${p}_BASE_URL`) ?? BASE_URLS[entry.id]).replace(/\/+$/, ""),
    };
  }

  const thresholdDefault = num(source, "ARCTIC_SHIFT_FAILURE_THRESHOLD", 3, 1, 100);
  const cooldownDefaultSeconds = num(source, "ARCTIC_SHIFT_RECOVERY_PROBE_MINUTES", 5, 1, 1_440) * 60;

  return {
    priority,
    autoFailover: bool(source, "REDDIT_AUTO_FAILOVER", true),
    autoFailback: bool(source, "REDDIT_AUTO_FAILBACK", true),
    paidProvidersEnabled: bool(source, "REDDIT_PAID_PROVIDERS_ENABLED", false),
    threadCommentsFallbackEnabled: bool(source, "REDDIT_THREAD_COMMENTS_FALLBACK_ENABLED", false),
    livePagesPerSync: num(source, "REDDIT_LIVE_MAX_PAGES_PER_SYNC", 4, 1, 40),
    circuit: {
      failureThreshold: num(source, "REDDIT_PROVIDER_CIRCUIT_THRESHOLD", thresholdDefault, 1, 100),
      cooldownMs: num(source, "REDDIT_PROVIDER_COOLDOWN_SECONDS", cooldownDefaultSeconds, 30, 86_400) * 1000,
      maxCooldownMs: num(source, "REDDIT_PROVIDER_MAX_COOLDOWN_SECONDS", 3_600, 60, 7 * 86_400) * 1000,
      recoverySuccesses: num(source, "REDDIT_PROVIDER_RECOVERY_SUCCESSES", 2, 1, 20),
      staleAfterMs: num(source, "REDDIT_PROVIDER_STALE_AFTER_MINUTES", 180, 10, 7 * 1_440) * 60_000,
    },
    budget: {
      monthlyTargetUsd: num(source, "REDDIT_MONTHLY_TARGET_USD", 50, 0, 100_000),
      monthlyMaxUsd: globalMax,
      warnRatio: 0.7,
      criticalRatio: 0.9,
    },
    retention: {
      days: num(source, "REDDIT_RETENTION_DAYS", 30, 1, 3_650),
      enabled: bool(source, "REDDIT_RETENTION_ENABLED", false),
      batchSize: num(source, "REDDIT_RETENTION_BATCH_SIZE", 1_000, 10, 50_000),
      maxBatches: num(source, "REDDIT_RETENTION_MAX_BATCHES", 50, 1, 10_000),
    },
    backfill: {
      enabled: bool(source, "REDDIT_BACKFILL_ENABLED", true),
      paidEnabled: bool(source, "REDDIT_PAID_BACKFILL_ENABLED", false),
    },
    mindcaseAuthorized,
    providers,
    warnings,
  };
}

/** Why a configured provider may not run, or null when configuration allows it. */
export function configurationBlocker(
  config: RedditSourcesConfig,
  id: RedditSourceId,
): string | null {
  const p = config.providers[id];
  if (!p.enabled) return "disabled";
  if (p.paid && id !== "mindcase" && !config.paidProvidersEnabled) return "paid-providers-disabled";
  if (!p.credentialsPresent) return "credentials-missing";
  // Credit-funded providers need credits the operator has actually bought and
  // declared (never purchased automatically), anchored to a point in time.
  if (p.paid && id !== "mindcase" && p.creditFunded) {
    if (p.prepaidCredits <= 0 && p.includedUnits <= 0) return "no-prepaid-credits";
    if (p.prepaidCredits > 0 && !p.prepaidCreditsAsOf) return "prepaid-credits-unanchored";
  }
  return null;
}

let cached: RedditSourcesConfig | undefined;

export function getRedditSourcesConfig(): RedditSourcesConfig {
  if (!cached) cached = buildRedditSourcesConfig(process.env);
  return cached;
}

/** Tests only. */
export function setRedditSourcesConfigForTests(config: RedditSourcesConfig | undefined): void {
  cached = config;
}

/** The API key for one provider. Only adapters call this, only to set a header. */
export function apiKeyFor(id: RedditSourceId, source: EnvSource = process.env): string | undefined {
  const keyVar = KEY_VARS[id];
  return keyVar ? raw(source, keyVar) : undefined;
}

/** One secret-free line for the boot banner. */
export function describeRedditSources(config: RedditSourcesConfig): string {
  const chain = config.priority
    .map((id) => {
      const blocker = configurationBlocker(config, id);
      return `${id}${blocker ? `(${blocker})` : ""}`;
    })
    .join(">");
  return [
    "[reddit-sources]",
    `priority=${chain}`,
    `failover=${config.autoFailover}`,
    `failback=${config.autoFailback}`,
    `paid=${config.paidProvidersEnabled}`,
    `threshold=${config.circuit.failureThreshold}`,
    `cooldown=${config.circuit.cooldownMs / 1000}s`,
    `maxCooldown=${config.circuit.maxCooldownMs / 1000}s`,
    `recoverySuccesses=${config.circuit.recoverySuccesses}`,
    `budget=${config.budget.monthlyTargetUsd}/${config.budget.monthlyMaxUsd}USD`,
    `retention=${config.retention.days}d${config.retention.enabled ? "" : "(dry-run)"}`,
    ...config.warnings.map((w) => `warning="${w}"`),
  ].join(" ");
}
