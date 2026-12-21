import assert from "node:assert/strict";
import { describe, it } from "node:test";

/**
 * QA-001 (2026-12-20): with a real market-data provider configured, a failed
 * option-chain request was answered with DEMO contracts (strikes, premiums,
 * Greeks) under a "delayed/EOD" caveat — on the API process, where provider
 * calls are always refused, that meant every chain shown was invented.
 *
 * A real provider that does not answer now yields an EMPTY chain with a
 * warning. The provider here is the Polygon stub, which throws without any
 * network access; this file runs in its own process (node --test isolation),
 * so setting the env before importing does not leak into other tests.
 */
process.env.MARKET_DATA_PROVIDER = "polygon";

const { getOptionChain, unavailableOptionChain, clearMarketDataCache } = await import(
  "../marketData.service.js"
);

describe("option chain with a real provider that does not answer", () => {
  it("serves no contracts and no expirations, never demo ones", async () => {
    clearMarketDataCache();
    const chain = await getOptionChain({ underlying: "rddt" });
    assert.equal(chain.underlying, "RDDT");
    assert.equal(chain.provider, "polygon");
    assert.equal(chain.isMock, false);
    assert.deepEqual(chain.contracts, []);
    assert.deepEqual(chain.expirationDates, []);
    assert.match(chain.warning ?? "", /No option chain is shown/);
  });

  it("builds the unavailable shape without anything that reads as a quote", () => {
    const chain = unavailableOptionChain("GME", "No option chain is shown.");
    assert.equal(chain.contracts.length, 0);
    assert.equal(chain.isMock, false);
    assert.equal(chain.isDelayed, true);
    assert.equal(chain.warning, "No option chain is shown.");
  });
});
