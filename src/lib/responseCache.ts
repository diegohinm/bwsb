import { getRedditContentPolicy } from "../config/redditContentPolicy.js";

/**
 * THE API RESPONSE CACHE — layer 3 of three.
 *
 *   1. PostgreSQL      the source of truth: workers write, the API only reads
 *   2. Snapshots       precomputed rankings/pulse/quotes (worker-written rows)
 *   3. This cache      a bounded in-memory LRU in front of the API's DB reads
 *
 * THE RULE THAT MATTERS: a cache miss or an expiry runs the LOADER, and every
 * loader given to this cache is a DATABASE read. Nothing here can cause a
 * provider request — the API role cannot make one anyway (config/serviceRole.ts
 * assertProviderCallsAllowed), and the isolation tests assert that the routes
 * using this module import no provider. Expiry costs one DB round-trip, never
 * money.
 *
 * Also:
 *   - BOUNDED: at most `maxEntries` keys, least-recently-used evicted first.
 *   - STAMPEDE PROTECTION: concurrent misses on one key share ONE load.
 *   - FAILURES ARE NOT CACHED: the next caller retries.
 *   - PER-USER ISOLATION: a user-scoped namespace REQUIRES a userId and keys
 *     on it, so one user's response can never be served to another.
 *   - CROSS-PROCESS INVALIDATION without Redis: workers bump a row in
 *     `cache_versions` after writing a snapshot; each API process polls that
 *     table (one tiny query every few seconds) and drops a namespace whose
 *     version moved. TTLs bound staleness even if polling stops.
 */

export type CacheNamespaceConfig = {
  ttlMs: number;
  /** True for responses that depend on who is asking. */
  perUser?: boolean;
};

type Entry = { value: unknown; expiresAt: number; namespace: string; version: bigint };

export type ResponseCacheStats = {
  entries: number;
  hits: number;
  misses: number;
  loads: number;
  sharedLoads: number;
  evictions: number;
  invalidations: number;
};

export class ResponseCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly versions = new Map<string, bigint>();
  private readonly stats: ResponseCacheStats = {
    entries: 0, hits: 0, misses: 0, loads: 0, sharedLoads: 0, evictions: 0, invalidations: 0,
  };

  constructor(
    private readonly namespaces: Record<string, CacheNamespaceConfig>,
    private readonly maxEntries = 500,
    private readonly now: () => number = Date.now,
    /**
     * Prefixed to every key: the Reddit content-policy version. A response
     * built under one display policy is a different entry from the same request
     * under another, so a policy change can never be answered from a cache
     * filled before it.
     */
    private readonly policyVersion: () => string = () => "",
  ) {}

  private keyFor(namespace: string, key: string, userId: string | null | undefined): string {
    const config = this.namespaces[namespace];
    if (!config) throw new Error(`responseCache: unknown namespace "${namespace}"`);
    const policy = `p:${this.policyVersion()}`;
    if (config.perUser) {
      if (!userId) throw new Error(`responseCache: namespace "${namespace}" is per-user and needs a userId`);
      return `${namespace}|${policy}|u:${userId}|${key}`;
    }
    return `${namespace}|${policy}|${key}`;
  }

  /** Read through the cache. `load` MUST be a database read. */
  async get<T>(params: { namespace: string; key: string; userId?: string | null; load: () => Promise<T> }): Promise<T> {
    const full = this.keyFor(params.namespace, params.key, params.userId);
    const now = this.now();
    const version = this.versions.get(params.namespace) ?? 0n;
    const hit = this.entries.get(full);
    if (hit && hit.expiresAt > now && hit.version === version) {
      // Refresh LRU position.
      this.entries.delete(full);
      this.entries.set(full, hit);
      this.stats.hits += 1;
      return hit.value as T;
    }
    if (hit) this.entries.delete(full);
    this.stats.misses += 1;

    const pending = this.inFlight.get(full);
    if (pending) {
      this.stats.sharedLoads += 1;
      return pending as Promise<T>;
    }
    this.stats.loads += 1;
    const ttl = this.namespaces[params.namespace]!.ttlMs;
    const load = params.load().then(
      (value) => {
        this.inFlight.delete(full);
        // A version bump during the load means the value may predate the new
        // data: serve it to the waiting callers, but do not keep it.
        if ((this.versions.get(params.namespace) ?? 0n) === version) {
          this.entries.set(full, { value, expiresAt: this.now() + ttl, namespace: params.namespace, version });
          this.evict();
        }
        return value;
      },
      (err: unknown) => {
        this.inFlight.delete(full);
        throw err;
      },
    );
    this.inFlight.set(full, load);
    return load;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.stats.evictions += 1;
    }
  }

  /** Apply versions read from cache_versions; drops namespaces that moved. */
  applyVersions(rows: { namespace: string; version: bigint }[]): string[] {
    const changed: string[] = [];
    for (const row of rows) {
      const previous = this.versions.get(row.namespace);
      if (previous === undefined || previous !== row.version) {
        this.versions.set(row.namespace, row.version);
        if (previous !== undefined) {
          changed.push(row.namespace);
          this.invalidate(row.namespace);
        }
      }
    }
    return changed;
  }

  /** Drop every entry of every namespace. */
  invalidateAll(): void {
    this.entries.clear();
  }

  invalidate(namespace: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.namespace === namespace) this.entries.delete(key);
    }
    this.stats.invalidations += 1;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  snapshot(): ResponseCacheStats {
    return { ...this.stats, entries: this.entries.size };
  }
}

/** Namespaces and TTLs. Configurable through RESPONSE_CACHE_TTL_SECONDS. */
function ttl(defaultSeconds: number): number {
  const override = Number(process.env.RESPONSE_CACHE_TTL_SECONDS);
  return (Number.isFinite(override) && override >= 0 ? override : defaultSeconds) * 1000;
}

export const RESPONSE_CACHE_NAMESPACES = {
  "dashboard.ticker-strip": { ttlMs: ttl(15) },
  "dashboard.trending": { ttlMs: ttl(15) },
  "dashboard.market-pulse": { ttlMs: ttl(15) },
  "market.movers": { ttlMs: ttl(15) },
  /**
   * Holds no entries. Bumped when Reddit content is redacted or deleted, so
   * every API process drops its in-memory Reddit responses (Pulse, Banbets,
   * the dashboard) at its next poll instead of after their TTL.
   */
  "reddit.content": { ttlMs: ttl(15) },
} satisfies Record<string, CacheNamespaceConfig>;

export type ResponseCacheNamespace = keyof typeof RESPONSE_CACHE_NAMESPACES;

export const responseCache = new ResponseCache(
  RESPONSE_CACHE_NAMESPACES,
  Number(process.env.RESPONSE_CACHE_MAX_ENTRIES) || 500,
  Date.now,
  () => getRedditContentPolicy().version,
);
