import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "../config/env.js";

/**
 * Supabase admin client.
 *
 * Uses the service role key, which bypasses Row Level Security.
 * SERVER-SIDE ONLY — must never be imported by or shipped to the frontend.
 *
 * Created on first use, not at import: a module that merely imports the storage
 * service (avatar validation, say) must not need Supabase credentials. The API
 * still refuses to start without them — see config/requireConnectionEnv.ts.
 * One instance per process, like the Prisma client.
 */
let client: SupabaseClient | null = null;

/**
 * Upper bound for one Supabase HTTP request (Storage uploads/deletes run on a
 * user's request thread). supabase-js sets no timeout of its own, so a hung
 * Storage call would hold the request open indefinitely. Not retried: an
 * upload is not idempotent and the user can simply try again.
 */
export const SUPABASE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * `fetch` that gives up after `timeoutMs`, while still honouring a signal the
 * caller passed. The abort surfaces as a supabase-js `{ error }`, which the
 * callers already handle.
 */
export function fetchWithTimeout(
  timeoutMs: number,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return baseFetch(input, { ...init, signal });
  };
}

export function getSupabaseAdmin(): SupabaseClient {
  client ??= createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: { fetch: fetchWithTimeout(SUPABASE_REQUEST_TIMEOUT_MS) },
  });
  return client;
}
