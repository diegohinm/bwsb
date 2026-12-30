/**
 * WHERE THE E2E FIXTURES MAY BE WRITTEN: a database on this machine, on purpose.
 *
 * The fixtures are synthetic rows shaped exactly like production rows (not
 * flagged as mock), so the browser suite exercises the populated states the
 * real pipeline produces. That is also why they must never reach a real
 * database: nothing downstream could tell them apart. Three independent
 * conditions, all required:
 *
 *   - E2E_FIXTURES=1, so nothing writes them by accident;
 *   - NODE_ENV is not production;
 *   - DATABASE_URL points at 127.0.0.1, localhost or ::1. A deployed database
 *     (Supabase, its pooler, Render) is never on loopback.
 *
 * The reasons never quote the URL: it carries a password.
 */
export function fixtureRefusals(environment: Record<string, string | undefined>): string[] {
  const refusals: string[] = [];
  if (environment.E2E_FIXTURES !== "1") refusals.push("E2E_FIXTURES=1 is not set");
  if (environment.NODE_ENV === "production") refusals.push("NODE_ENV is production");
  let host: string | null = null;
  try {
    host = new URL(environment.DATABASE_URL?.trim() ?? "").hostname;
  } catch {
    // Unparseable: refused below.
  }
  if (host === null || !["127.0.0.1", "localhost", "[::1]"].includes(host)) {
    refusals.push("DATABASE_URL is not a database on this machine (127.0.0.1, localhost or ::1)");
  }
  return refusals;
}
