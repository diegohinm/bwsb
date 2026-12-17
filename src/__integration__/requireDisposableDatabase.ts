import { disposableDatabaseRefusals } from "./testDatabaseGuard.js";

/**
 * Side-effect guard for integration files whose fixtures cannot be cleaned up
 * (append-only ledgers) or that need empty tables. Import it right after
 * requireTestDatabase.js.
 *
 * scripts/run-integration-tests.mjs finds the files that import this module and
 * runs them, and only them, against the throwaway PostgreSQL container it starts.
 * Anywhere else the whole file FAILS before any test runs. It does not skip:
 * a missing database must be visible in the results.
 */
const refusals = disposableDatabaseRefusals(process.env);

if (refusals.length > 0) {
  throw new Error(
    "Refusing to run a disposable-database integration test:\n" +
      refusals.map((reason) => `  - ${reason}`).join("\n") +
      "\nRun `npm run test:integration`, which starts a throwaway PostgreSQL for it. See prisma/README.md → CI integration tests.",
  );
}
