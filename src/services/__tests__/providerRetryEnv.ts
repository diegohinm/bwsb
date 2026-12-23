/**
 * Environment for providerRetry.test.ts and providerLeaseRetry.test.ts —
 * imported FIRST, so it is in place
 * before config/env.ts parses process.env (ESM evaluates this module before the
 * test file's remaining imports, and dotenv never overrides a set variable).
 *
 * Every value is fake. fetch is stubbed in the test, so nothing leaves the
 * process; the DATABASE_URL points at a closed local port for the same reason.
 */
Object.assign(process.env, {
  NODE_ENV: "test",
  SERVICE_ROLE: "worker",
  DATABASE_URL: "postgresql://test:test@127.0.0.1:1/testdb",
  SUPABASE_URL: "https://test.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  MINDCASE_API_KEY: "mc-test-key",
  MINDCASE_FALLBACK_ENABLED: "true",
  MINDCASE_SPENDING_APPROVED: "true",
  MINDCASE_BASE_URL: "https://api.mindcase.test/api/v1",
  MINDCASE_MAX_RETRIES: "2",
  // Pinned so a developer .env cannot shorten the poll wait the lease test cuts short.
  MINDCASE_POLL_INTERVAL_MS: "3000",
  MINDCASE_MAX_POLLS: "10",
  DATABENTO_API_KEY: "db-test-key",
});
