import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { responseCache, type ResponseCacheNamespace } from "../../lib/responseCache.js";
import { memoryCache } from "./memoryCache.js";

/**
 * Cross-process cache invalidation through PostgreSQL (`cache_versions`), so no
 * Redis is needed: a worker bumps a namespace after writing new snapshot rows,
 * and every API process polls the (tiny) table and drops that namespace.
 */

/** Worker side. Best-effort: a failed bump only means TTL-bounded staleness. */
export async function bumpCacheVersions(namespaces: readonly ResponseCacheNamespace[]): Promise<void> {
  for (const namespace of namespaces) {
    try {
      await prisma.$executeRaw(Prisma.sql`
        INSERT INTO cache_versions (namespace, version, updated_at) VALUES (${namespace}, 1, now())
        ON CONFLICT (namespace) DO UPDATE SET version = cache_versions.version + 1, updated_at = now()`);
    } catch (err) {
      console.warn("[cache-versions] bump failed (TTL still bounds staleness):", err instanceof Error ? err.message.split("\n")[0] : err);
      return;
    }
  }
}

/** Wrap a worker job so a successful run invalidates the API caches it feeds. */
export function withCacheBump<T>(run: () => Promise<T>, namespaces: readonly ResponseCacheNamespace[]): () => Promise<T> {
  return async () => {
    const result = await run();
    await bumpCacheVersions(namespaces);
    return result;
  };
}

let timer: NodeJS.Timeout | undefined;

/** API side: poll versions every `intervalMs`. Idempotent. */
export function startCacheVersionPolling(intervalMs = 5_000): void {
  if (timer) return;
  let warned = false;
  const poll = async () => {
    try {
      const rows = await prisma.$queryRaw<{ namespace: string; version: bigint }[]>(
        Prisma.sql`SELECT namespace, version FROM cache_versions`,
      );
      const changed = responseCache.applyVersions(
        rows.map((r) => ({ namespace: r.namespace, version: BigInt(r.version) })),
      );
      // Content was redacted elsewhere: every cached Reddit response goes, the
      // in-memory ones (Pulse, Banbets) included — they are not namespaced.
      if (changed.includes("reddit.content")) {
        responseCache.invalidateAll();
        memoryCache.clear();
      }
      warned = false;
    } catch (err) {
      if (!warned) {
        console.warn("[cache-versions] poll failed; TTLs alone bound staleness:", err instanceof Error ? err.message.split("\n")[0] : err);
        warned = true;
      }
    }
  };
  void poll();
  timer = setInterval(() => void poll(), intervalMs);
  timer.unref();
}

export function stopCacheVersionPolling(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
