/**
 * Side-effect module for marketCoverage.test.ts, imported right after the
 * database guards and before anything that parses config/env.ts.
 *
 * Every value is fake, and fetch is stubbed in the test, so the "key" never
 * leaves the process. MARKET_DATA_PROVIDER=databento makes the API-side gap
 * computation read market_data_coverage, which is what is under test.
 */
Object.assign(process.env, {
  SERVICE_ROLE: "worker",
  MARKET_DATA_PROVIDER: "databento",
  DATABENTO_API_KEY: "db-test-key",
});
