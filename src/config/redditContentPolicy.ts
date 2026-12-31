import { createHash } from "node:crypto";

/**
 * WHAT MAY BE SHOWN OF REDDIT CONTENT, AND TO WHOM IT IS ATTRIBUTED.
 *
 * Separate from what may be ACQUIRED (services/reddit/sources/sourceConfig.ts,
 * the `<P>_ENABLED` flags) on purpose. Being able to fetch a comment, being
 * allowed to compute statistics from it and being allowed to show it are three
 * different permissions, and none implies another:
 *
 *   acquisition  `<P>_ENABLED` (sourceConfig) — unchanged, not duplicated here
 *   analytics    REDDIT_ANALYTICS_ENABLED and `<P>_ANALYTICS_ENABLED`
 *   display      REDDIT_CONTENT_DISPLAY_MODE and `<P>_CONTENT_DISPLAY_MODE`
 *   usernames    `<P>_USERNAME_DISPLAY_ENABLED`
 *   retention    REDDIT_RETENTION_DAYS (shared with sourceConfig) and
 *                `<P>_RAW_RETENTION_DAYS`, which may only shorten it
 *
 * EVERY PERMISSION DEFAULTS TO OFF, globally and per provider, so a deploy that
 * sets nothing shows nothing. Nothing in this file can start a provider or
 * spend money: changing a display mode changes what the API returns, never what
 * the worker fetches.
 *
 * The EFFECTIVE mode for a record is the most restrictive of the global mode and
 * the mode of every provider the stored copy came from. Unknown or missing
 * provenance is DISABLED. FULL needs REDDIT_CONTENT_FULL_DISPLAY_ENABLED as well
 * as an explicit FULL mode, and is never reached by default or by fallback.
 *
 * A pure builder over an explicit env map (tests never read `.env`) plus a
 * memoized accessor. Built at boot by both processes, so a bad value stops the
 * process instead of being discovered on the first request.
 */

type EnvSource = Record<string, string | undefined>;

export const DISPLAY_MODES = ["disabled", "metadata_only", "preview", "full"] as const;
export type DisplayMode = (typeof DISPLAY_MODES)[number];

const RANK: Record<DisplayMode, number> = { disabled: 0, metadata_only: 1, preview: 2, full: 3 };

/** The most restrictive of the modes given; DISABLED for none. */
export function mostRestrictive(...modes: DisplayMode[]): DisplayMode {
  if (modes.length === 0) return "disabled";
  return modes.reduce((a, b) => (RANK[b] < RANK[a] ? b : a));
}

export function permits(mode: DisplayMode, needed: DisplayMode): boolean {
  return RANK[mode] >= RANK[needed];
}

/**
 * Every provenance label a stored Reddit-derived row can carry
 * (`social_posts.provider`, `social_comments.provider`, `wsb_banbets.provider`,
 * `reddit_posts.sources`). Anything else is unknown, and unknown is DISABLED.
 */
export const CONTENT_PROVENANCES = [
  "arctic_shift",
  "pullpush",
  "fetchlayer",
  "socialtap",
  "scrapecreators",
  "mindcase",
  "reddit_official",
  "brandwatch",
  /** Synthetic local fixtures. No Reddit content, but still off unless configured. */
  "mock",
] as const;
export type ContentProvenance = (typeof CONTENT_PROVENANCES)[number];

export function isContentProvenance(value: unknown): value is ContentProvenance {
  return typeof value === "string" && (CONTENT_PROVENANCES as readonly string[]).includes(value);
}

const PREFIX: Record<ContentProvenance, string> = {
  arctic_shift: "ARCTIC_SHIFT",
  pullpush: "PULLPUSH",
  fetchlayer: "FETCHLAYER",
  socialtap: "SOCIALTAP",
  scrapecreators: "SCRAPECREATORS",
  mindcase: "MINDCASE",
  reddit_official: "REDDIT_OFFICIAL",
  brandwatch: "BRANDWATCH",
  mock: "MOCK",
};

/** Product bounds for an excerpt. 100 is a design choice, not a legal threshold. */
export const PREVIEW_LENGTH_BOUNDS = { min: 20, max: 500, default: 100 } as const;

export type ProviderUsagePolicy = {
  provenance: ContentProvenance;
  displayMode: DisplayMode;
  previewMaxLength: number;
  analytics: boolean;
  usernames: boolean;
  rawRetentionDays: number;
};

export type RedditContentPolicy = {
  /** Short hash of everything below. Part of every response-cache key. */
  version: string;
  enforcement: boolean;
  displayMode: DisplayMode;
  previewMaxLength: number;
  expandEnabled: boolean;
  externalLinks: boolean;
  fullDisplayEnabled: boolean;
  analyticsEnabled: boolean;
  retentionDays: number;
  providers: Record<ContentProvenance, ProviderUsagePolicy>;
};

export class RedditContentPolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RedditContentPolicyConfigError";
  }
}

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
  throw new RedditContentPolicyConfigError(`${key} must be true or false (got "${v}").`);
}

function mode(source: EnvSource, key: string, fallback: DisplayMode): DisplayMode {
  const v = raw(source, key)?.toLowerCase();
  if (v === undefined) return fallback;
  if ((DISPLAY_MODES as readonly string[]).includes(v)) return v as DisplayMode;
  throw new RedditContentPolicyConfigError(`${key} must be one of ${DISPLAY_MODES.join(", ")} (got "${v}").`);
}

/** Out of range is an ERROR, not a clamp: a policy value is never silently changed. */
function int(source: EnvSource, key: string, fallback: number, min: number, max: number): number {
  const v = raw(source, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RedditContentPolicyConfigError(`${key} must be an integer from ${min} to ${max} (got "${v}").`);
  }
  return n;
}

/**
 * Suffixes distinctive enough that a key ending in one can only be meant for
 * this policy. `_ANALYTICS_ENABLED` is deliberately absent: it is generic
 * enough that an unrelated variable could end with it, and refusing to start
 * over somebody else's setting would be its own outage.
 */
const PROVIDER_SUFFIXES = [
  "_CONTENT_DISPLAY_MODE",
  "_CONTENT_PREVIEW_MAX_LENGTH",
  "_USERNAME_DISPLAY_ENABLED",
  "_RAW_RETENTION_DAYS",
] as const;

export function buildRedditContentPolicy(
  source: EnvSource,
  options: { production: boolean },
): RedditContentPolicy {
  const enforcement = bool(source, "REDDIT_CONTENT_POLICY_ENFORCEMENT_ENABLED", true);
  if (!enforcement && options.production) {
    throw new RedditContentPolicyConfigError(
      "REDDIT_CONTENT_POLICY_ENFORCEMENT_ENABLED=false is refused in production: provider permissions cannot be bypassed there.",
    );
  }

  const fullDisplayEnabled = bool(source, "REDDIT_CONTENT_FULL_DISPLAY_ENABLED", false);
  const displayMode = mode(source, "REDDIT_CONTENT_DISPLAY_MODE", "disabled");
  if (displayMode === "full" && !fullDisplayEnabled) {
    throw new RedditContentPolicyConfigError(
      "REDDIT_CONTENT_DISPLAY_MODE=full also needs REDDIT_CONTENT_FULL_DISPLAY_ENABLED=true (complete content is never shown by default).",
    );
  }
  const expandEnabled = bool(source, "REDDIT_CONTENT_EXPAND_ENABLED", false);
  if (expandEnabled && displayMode !== "full") {
    throw new RedditContentPolicyConfigError(
      "REDDIT_CONTENT_EXPAND_ENABLED=true reveals complete content and is only valid with REDDIT_CONTENT_DISPLAY_MODE=full.",
    );
  }

  const previewMaxLength = int(
    source,
    "REDDIT_CONTENT_PREVIEW_MAX_LENGTH",
    PREVIEW_LENGTH_BOUNDS.default,
    PREVIEW_LENGTH_BOUNDS.min,
    PREVIEW_LENGTH_BOUNDS.max,
  );
  // Same variable, same bounds as sourceConfig's retention.days.
  const retentionDays = int(source, "REDDIT_RETENTION_DAYS", 30, 1, 3_650);

  // A misspelt provider prefix would otherwise be a permission nobody applies.
  const known = new Set(Object.values(PREFIX));
  for (const key of Object.keys(source)) {
    const suffix = PROVIDER_SUFFIXES.find((s) => key.endsWith(s));
    if (!suffix || key.startsWith("REDDIT_CONTENT_")) continue;
    const prefix = key.slice(0, -suffix.length);
    if (!known.has(prefix) && raw(source, key) !== undefined) {
      throw new RedditContentPolicyConfigError(
        `${key} names an unknown provider "${prefix}". Known: ${[...known].join(", ")}.`,
      );
    }
  }

  const providers = {} as Record<ContentProvenance, ProviderUsagePolicy>;
  for (const provenance of CONTENT_PROVENANCES) {
    const p = PREFIX[provenance];
    const providerMode = mode(source, `${p}_CONTENT_DISPLAY_MODE`, "disabled");
    if (providerMode === "full" && !fullDisplayEnabled) {
      throw new RedditContentPolicyConfigError(
        `${p}_CONTENT_DISPLAY_MODE=full also needs REDDIT_CONTENT_FULL_DISPLAY_ENABLED=true.`,
      );
    }
    const length = int(source, `${p}_CONTENT_PREVIEW_MAX_LENGTH`, previewMaxLength, PREVIEW_LENGTH_BOUNDS.min, PREVIEW_LENGTH_BOUNDS.max);
    if (length > previewMaxLength) {
      throw new RedditContentPolicyConfigError(
        `${p}_CONTENT_PREVIEW_MAX_LENGTH=${length} exceeds REDDIT_CONTENT_PREVIEW_MAX_LENGTH=${previewMaxLength}; a provider limit may only be shorter.`,
      );
    }
    const days = int(source, `${p}_RAW_RETENTION_DAYS`, retentionDays, 1, 3_650);
    if (days > retentionDays) {
      throw new RedditContentPolicyConfigError(
        `${p}_RAW_RETENTION_DAYS=${days} exceeds REDDIT_RETENTION_DAYS=${retentionDays}; a provider period may only be shorter.`,
      );
    }
    providers[provenance] = {
      provenance,
      displayMode: providerMode,
      previewMaxLength: length,
      analytics: bool(source, `${p}_ANALYTICS_ENABLED`, false),
      usernames: bool(source, `${p}_USERNAME_DISPLAY_ENABLED`, false),
      rawRetentionDays: days,
    };
  }

  const policy: Omit<RedditContentPolicy, "version"> = {
    enforcement,
    displayMode,
    previewMaxLength,
    expandEnabled,
    externalLinks: bool(source, "REDDIT_CONTENT_EXTERNAL_LINK", true),
    fullDisplayEnabled,
    analyticsEnabled: bool(source, "REDDIT_ANALYTICS_ENABLED", false),
    retentionDays,
    providers,
  };
  return { ...policy, version: policyVersion(policy) };
}

function policyVersion(policy: Omit<RedditContentPolicy, "version">): string {
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex").slice(0, 12);
}

let cached: RedditContentPolicy | undefined;

export function getRedditContentPolicy(): RedditContentPolicy {
  if (!cached) {
    cached = buildRedditContentPolicy(process.env, { production: process.env.NODE_ENV === "production" });
  }
  return cached;
}

/** Tests only. `undefined` re-reads the environment on next use. */
export function setRedditContentPolicyForTests(policy: RedditContentPolicy | undefined): void {
  cached = policy;
}

/** One line for the boot banner. Contains no secret (there are none here). */
export function describeRedditContentPolicy(policy: RedditContentPolicy): string {
  const permitted = Object.values(policy.providers)
    .filter((p) => p.displayMode !== "disabled" || p.analytics || p.usernames)
    .map((p) => `${p.provenance}(display=${p.displayMode},analytics=${p.analytics},usernames=${p.usernames})`);
  return [
    "[reddit-content-policy]",
    `version=${policy.version}`,
    `enforcement=${policy.enforcement}`,
    `display=${policy.displayMode}`,
    `previewMax=${policy.previewMaxLength}`,
    `expand=${policy.expandEnabled}`,
    `full=${policy.fullDisplayEnabled}`,
    `links=${policy.externalLinks}`,
    `analytics=${policy.analyticsEnabled}`,
    `providers=${permitted.length > 0 ? permitted.join(",") : "none-permitted"}`,
  ].join(" ");
}
