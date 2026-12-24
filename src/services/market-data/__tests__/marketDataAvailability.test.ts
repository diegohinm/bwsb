import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assessQuoteIngestion,
  quoteErrorKind,
  withIngestion,
  type QuoteIngestionInput,
} from "../marketDataAvailability.js";
import type { MarketDataProviderStatus } from "../marketData.types.js";

/**
 * GET /api/market-data/status must not read "ready" while the worker cannot
 * ingest a single quote (2026-12-20 audit, QA-002: Databento configured, every
 * refreshMarketQuotes run failing authentication, no success since 2026-12-02).
 */

const NOW = new Date("2026-12-20T22:50:00.000Z");

const configured: MarketDataProviderStatus = {
  provider: "databento",
  status: "ready",
  displayMode: "delayed",
  realtimeEnabled: false,
  optionsRealtimeEnabled: false,
  overnightEnabled: false,
  source: "databento",
  message: "Databento provider configured.",
  updatedAt: NOW.toISOString(),
};

function input(overrides: Partial<QuoteIngestionInput> = {}): QuoteIngestionInput {
  return {
    latestRun: { status: "success", finishedAt: "2026-12-20T22:45:00.000Z", errorMessage: null },
    lastSuccessAt: "2026-12-20T22:45:00.000Z",
    latestQuoteAt: "2026-12-18T20:59:00.000Z",
    storedSymbols: 16,
    now: NOW,
    staleAfterSeconds: 900,
    ...overrides,
  };
}

describe("quote ingestion evidence", () => {
  it("distinguishes a successful request from a current session quote", () => {
    const now = new Date("2026-12-24T00:13:40Z");
    const finishedAt = "2026-12-24T00:13:36Z";
    for (const latestQuoteAt of [null, "2026-12-22T20:59:00Z"]) {
      const state = assessQuoteIngestion(input({
        now, latestQuoteAt, lastSuccessAt: finishedAt,
        providerDataAvailableUntil: "2026-12-23T05:00:00Z",
        latestRun: { status: "success_without_change", finishedAt, errorMessage: null },
      }));
      assert.equal(state.status, "outdated");
      assert.equal(state.providerDataAvailableUntil, "2026-12-23T05:00:00.000Z");
      assert.equal(state.lastErrorKind, null);
      assert.equal(withIngestion(configured, state).status, "degraded");
    }
  });

  // 2026-12-24 pass: Databento's own metadata said EQUS.MINI ended at
  // 2026-12-23T05:00Z, before the Dec 23 session opened (14:30Z). That is the
  // provider not having published the session — not a worker bug — and the
  // status has to say which of the two it is.
  it("says when the provider has not published the latest session yet", () => {
    const now = new Date("2026-12-24T00:58:00Z");
    const state = assessQuoteIngestion(input({
      now, latestQuoteAt: "2026-12-22T20:59:00Z", lastSuccessAt: "2026-12-24T00:57:00Z",
      providerDataAvailableUntil: "2026-12-23T05:00:00.000Z",
      latestRun: { status: "success_without_change", finishedAt: "2026-12-24T00:57:00Z", errorMessage: null },
    }));
    assert.equal(state.status, "outdated");
    assert.equal(state.outdatedReason, "provider_not_published");
    assert.equal(state.latestSessionOpen, "2026-12-23T14:30:00.000Z");
    const message = withIngestion(configured, state).message ?? "";
    assert.match(message, /published data only through 2026-12-23T05:00:00.000Z/);
    assert.match(message, /opened 2026-12-23T14:30:00.000Z is not available from it yet/);
  });

  it("calls it not_stored when the provider HAS the session and our store does not", () => {
    const now = new Date("2026-12-24T00:58:00Z");
    const state = assessQuoteIngestion(input({
      now, latestQuoteAt: "2026-12-22T20:59:00Z", lastSuccessAt: "2026-12-24T00:57:00Z",
      providerDataAvailableUntil: "2026-12-24T00:30:00.000Z",
      latestRun: { status: "success_without_change", finishedAt: "2026-12-24T00:57:00Z", errorMessage: null },
    }));
    assert.equal(state.outdatedReason, "not_stored");
    assert.match(withIngestion(configured, state).message ?? "", /no usable quote is stored for the latest regular session/);
  });

  it("does not guess a reason without the provider's availability end, and adds none when ok", () => {
    const now = new Date("2026-12-24T00:58:00Z");
    const unknown = assessQuoteIngestion(input({
      now, latestQuoteAt: "2026-12-22T20:59:00Z", lastSuccessAt: "2026-12-24T00:57:00Z",
      latestRun: { status: "success_without_change", finishedAt: "2026-12-24T00:57:00Z", errorMessage: null },
    }));
    assert.equal(unknown.outdatedReason, "unknown");
    const ok = assessQuoteIngestion(input({
      now, latestQuoteAt: "2026-12-23T20:59:00Z", lastSuccessAt: "2026-12-24T00:57:00Z",
      providerDataAvailableUntil: "2026-12-24T05:00:00.000Z",
      latestRun: { status: "success", finishedAt: "2026-12-24T00:57:00Z", errorMessage: null },
    }));
    assert.equal(ok.status, "ok");
    assert.equal("outdatedReason" in ok, false);
  });
  it("classifies the observed Databento auth failure as auth, never echoing it", () => {
    const msg =
      'Databento metadata.get_dataset_range failed: 400 {"detail":{"case":"auth_invalid_username_in_basic_auth","message":"Invalid username in ***';
    assert.equal(quoteErrorKind(msg), "auth");
    assert.equal(quoteErrorKind("HTTP 429 Too Many Requests"), "rate_limit");
    assert.equal(quoteErrorKind("fetch failed: getaddrinfo ENOTFOUND hist.databento.com"), "network");
    assert.equal(quoteErrorKind("Market closed; previous snapshots retained"), "provider");
    assert.equal(quoteErrorKind(null), null);
  });

  it("degrades a configured provider whose quote job is failing", () => {
    const ingestion = assessQuoteIngestion(input({
      latestRun: { status: "error", finishedAt: "2026-12-20T22:49:49.000Z", errorMessage: "auth_invalid_username_in_basic_auth" },
      lastSuccessAt: null,
      latestQuoteAt: "2026-12-01T20:59:00.000Z",
    }));
    assert.equal(ingestion.status, "failing");
    assert.equal(ingestion.lastErrorKind, "auth");

    const status = withIngestion(configured, ingestion);
    assert.equal(status.status, "degraded");
    assert.equal(status.configurationStatus, "ready");
    assert.match(status.message ?? "", /rejected the worker's credentials/);
    assert.match(status.message ?? "", /2026-12-01T20:59:00.000Z/);
    assert.doesNotMatch(JSON.stringify(status), /auth_invalid_username|Invalid username/);
  });

  it("degrades when no healthy run happened within the stale window, or none ever ran", () => {
    const stale = assessQuoteIngestion(input({ lastSuccessAt: "2026-12-20T20:00:00.000Z" }));
    assert.equal(stale.status, "stale");
    assert.equal(withIngestion(configured, stale).status, "degraded");

    const never = assessQuoteIngestion(input({ latestRun: null, lastSuccessAt: null }));
    assert.equal(never.status, "never");
    assert.match(withIngestion(configured, never).message ?? "", /never run/);
  });

  it("stays ready — message untouched — when ingestion is healthy", () => {
    const ok = assessQuoteIngestion(input());
    assert.equal(ok.status, "ok");
    const status = withIngestion(configured, ok);
    assert.equal(status.status, "ready");
    assert.equal(status.message, configured.message);
  });

  it("never upgrades a mock or misconfigured provider", () => {
    const failing = assessQuoteIngestion(input({
      latestRun: { status: "error", finishedAt: NOW.toISOString(), errorMessage: "x" },
    }));
    for (const s of ["mock", "misconfigured", "error"] as const) {
      assert.equal(withIngestion({ ...configured, status: s }, failing).status, s);
    }
  });
});
