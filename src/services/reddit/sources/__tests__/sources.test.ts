import "../../../../providers/reddit/__tests__/helpers.js";

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { RedditProviderError } from "../../../../providers/reddit/providerErrors.js";
import { describeNetworkError } from "../../../../providers/reddit/httpClient.js";
import { __setRuntimeConfigForTests } from "../../redditRuntimeConfig.js";
import { resultCoverage } from "../../redditSync.service.js";
import { fetchForSource, planStream, setSpendLedgerForTests } from "../../redditSourceRouter.js";
import { canonicalRedditId, walkDescending, type DescPage, type ParsedRecord } from "../adapter.js";
import { BudgetExceededError, createMemorySpendLedger, createSpendGate, type SpendGate } from "../budget.js";
import { isOperationEligible } from "../catalog.js";
import {
  classifyFailure,
  cooldownForFailures,
  effectiveState,
  onFailure,
  onSuccess,
  assessRecovery,
  type CircuitPolicy,
  type CircuitRow,
} from "../circuitBreaker.js";
import { planMissingRanges, subtractIntervals } from "../coverage.js";
import { fetchLayerAdapter, pullPushAdapter, scrapeCreatorsAdapter, socialTapAdapter } from "../liveAdapters.js";
import { selectStreamProviders } from "../selection.js";
import { buildRedditSourcesConfig, configurationBlocker, RedditSourcesConfigError, setRedditSourcesConfigForTests } from "../sourceConfig.js";
import type { SyncCursor } from "../../redditSync.service.js";

const NOW = new Date("2026-12-29T15:00:00Z");
const MIN = 60_000;
const POLICY: CircuitPolicy = { failureThreshold: 3, cooldownMs: 5 * MIN, maxCooldownMs: 60 * MIN, recoverySuccesses: 2 };
const closed: CircuitRow = { circuitState: "CLOSED", consecutiveFailures: 0, consecutiveSuccesses: 0, cooldownUntil: null };

function cursor(row: Partial<SyncCursor> = {}): SyncCursor {
  return {
    lastCreatedAt: null, lastExternalId: null, consecutiveEmptyRuns: 0, lastRowsReceived: 0, lastNewItems: 0,
    priority: 2, isActive: true, consecutiveFailures: 0, cooldownUntil: null, circuitState: "CLOSED",
    consecutiveSuccesses: 0, lastErrorCode: null, lastErrorMessage: null, lastSuccessfulSyncAt: null, lastAttemptAt: null, ...row,
  } as SyncCursor;
}

const PAID_ENV = {
  REDDIT_PAID_PROVIDERS_ENABLED: "true",
  FETCHLAYER_ENABLED: "true",
  FETCHLAYER_API_KEY: "fl-test-key",
  // Credits the operator bought and declared, read off the dashboard at AS_OF.
  FETCHLAYER_PREPAID_CREDITS: "1000",
  FETCHLAYER_PREPAID_CREDITS_AS_OF: "2026-12-01T00:00:00Z",
};

describe("source configuration", () => {
  it("defaults to the required order with Mindcase absent and paid providers off", () => {
    const config = buildRedditSourcesConfig({});
    assert.deepEqual(config.priority, ["arctic_shift", "pullpush", "socialtap", "fetchlayer", "scrapecreators"]);
    assert.equal(config.paidProvidersEnabled, false);
    assert.equal(config.providers.fetchlayer.enabled, false);
    assert.equal(config.providers.mindcase.enabled, false);
    assert.equal(config.budget.monthlyTargetUsd, 50);
    assert.equal(config.budget.monthlyMaxUsd, 80);
    assert.equal(config.retention.enabled, false, "retention starts as a dry run");
  });

  it("never activates Mindcase from the priority list alone", () => {
    const listed = buildRedditSourcesConfig({ REDDIT_PROVIDER_PRIORITY: "arctic_shift,mindcase" });
    assert.deepEqual(listed.priority, ["arctic_shift"]);
    assert.ok(listed.warnings.some((w) => /mindcase dropped/.test(w)));
    // One flag is not approval: a chain of only Mindcase resolves to nothing.
    assert.throws(
      () => buildRedditSourcesConfig({ REDDIT_PROVIDER_PRIORITY: "mindcase", MINDCASE_FALLBACK_ENABLED: "true" }),
      RedditSourcesConfigError,
    );
    const both = buildRedditSourcesConfig({
      REDDIT_PROVIDER_PRIORITY: "arctic_shift,mindcase",
      MINDCASE_FALLBACK_ENABLED: "true",
      MINDCASE_SPENDING_APPROVED: "true",
    });
    assert.deepEqual(both.priority, ["arctic_shift", "mindcase"], "only explicit, double approval adds it");
  });

  it("rejects unknown and duplicated providers instead of guessing", () => {
    assert.throws(() => buildRedditSourcesConfig({ REDDIT_PROVIDER_PRIORITY: "arctic_shift,reddit" }), RedditSourcesConfigError);
    assert.throws(() => buildRedditSourcesConfig({ REDDIT_PROVIDER_PRIORITY: "fetchlayer,fetchlayer" }), RedditSourcesConfigError);
  });
});

describe("catalog eligibility", () => {
  it("never selects an operation whose contract was not read", () => {
    for (const op of ["subredditPosts", "subredditComments", "postComments", "historicalWindow"] as const) {
      assert.equal(isOperationEligible("pullpush", op), false, `pullpush ${op}`);
    }
  });
  it("knows which providers have no subreddit-wide comment feed", () => {
    assert.equal(isOperationEligible("socialtap", "subredditComments"), false);
    assert.equal(isOperationEligible("scrapecreators", "subredditComments"), false);
    assert.equal(isOperationEligible("fetchlayer", "subredditComments"), true);
    assert.equal(isOperationEligible("arctic_shift", "subredditComments"), true);
  });
});

describe("circuit breaker", () => {
  it("opens only at the threshold, then backs off exponentially up to the cap", () => {
    let row = closed;
    for (let i = 0; i < 2; i += 1) row = { ...row, ...onFailure(row, { kind: "server" }, POLICY, NOW, () => 0) };
    assert.equal(row.circuitState, "CLOSED");
    const opened = onFailure(row, { kind: "server" }, POLICY, NOW, () => 0);
    assert.equal(opened.circuitState, "OPEN");
    assert.equal(opened.cooldownUntil!.getTime() - NOW.getTime(), 5 * MIN);
    assert.equal(cooldownForFailures(4, POLICY, () => 0), 10 * MIN);
    assert.equal(cooldownForFailures(30, POLICY, () => 1), 60 * MIN, "capped at the max cooldown, jitter included");
  });

  it("honours Retry-After as a floor and benches auth/credit failures for the maximum", () => {
    const limited = onFailure(closed, { kind: "rate_limit", retryAfterSeconds: 900 }, POLICY, NOW, () => 0);
    assert.equal(limited.circuitState, "OPEN");
    assert.ok(limited.cooldownUntil!.getTime() - NOW.getTime() >= 15 * MIN);
    const auth = onFailure(closed, { kind: "auth" }, POLICY, NOW);
    assert.equal(auth.cooldownUntil!.getTime() - NOW.getTime(), 60 * MIN);
  });

  it("does not count our own write failure against the provider", () => {
    const next = onFailure(closed, { kind: "persistence" }, POLICY, NOW);
    assert.equal(next.consecutiveFailures, 0);
    assert.equal(next.circuitState, "CLOSED");
  });

  it("goes HALF_OPEN when the cooldown expires and closes only after two VALID probes", () => {
    const open: CircuitRow = { circuitState: "OPEN", consecutiveFailures: 3, consecutiveSuccesses: 0, cooldownUntil: new Date(NOW.getTime() - 1) };
    assert.equal(effectiveState(open, NOW), "HALF_OPEN");
    const once = onSuccess(open, { validForRecovery: true }, POLICY, NOW);
    assert.equal(once.circuitState, "HALF_OPEN");
    const twice = onSuccess({ ...open, ...once }, { validForRecovery: true }, POLICY, NOW);
    assert.equal(twice.circuitState, "CLOSED");
    const empty = onSuccess(open, { validForRecovery: false }, POLICY, NOW);
    assert.equal(empty.circuitState, "OPEN", "an HTTP 200 that proves nothing is not recovery");
    const failedProbe = onFailure({ ...open, ...once }, { kind: "server" }, POLICY, NOW, () => 0);
    assert.equal(failedProbe.circuitState, "OPEN");
  });

  it("treats a legacy expired bench as a probe, not as healthy", () => {
    assert.equal(effectiveState({ circuitState: "CLOSED", consecutiveFailures: 5, consecutiveSuccesses: 0, cooldownUntil: new Date(NOW.getTime() - MIN) }, NOW), "HALF_OPEN");
  });

  it("judges recovery by fresh content, but lets an archive catch up", () => {
    const base = { itemCount: 10, lagSeconds: null, maxLagSeconds: 600, staleAfterMs: 180 * MIN, paginationValid: true, now: NOW };
    assert.equal(assessRecovery({ ...base, newestSeenAt: new Date(NOW.getTime() - 10 * MIN) }).valid, true);
    assert.equal(assessRecovery({ ...base, newestSeenAt: new Date(NOW.getTime() - 600 * MIN) }).valid, false);
    assert.equal(assessRecovery({ ...base, newestSeenAt: new Date(NOW.getTime() - 600 * MIN), catchingUp: true }).valid, true);
    assert.equal(assessRecovery({ ...base, itemCount: 0, newestSeenAt: null }).valid, false);
  });

  it("classifies the real causes, including redirect loops and exhausted credits", () => {
    assert.equal(classifyFailure(new RedditProviderError("fetchlayer", "client", "x", 401)).kind, "auth");
    assert.equal(classifyFailure(new RedditProviderError("fetchlayer", "client", "x", 402)).kind, "credits_exhausted");
    assert.equal(classifyFailure(new RedditProviderError("arctic_shift", "network", "GET x failed: fetch failed <- cause: redirect count exceeded")).kind, "redirect_loop");
    assert.equal(classifyFailure(new RedditProviderError("arctic_shift", "server", "x", 503)).kind, "server");
    assert.equal(classifyFailure(new BudgetExceededError("global", "x")).kind, "budget_exhausted");
    const limited = classifyFailure(new RedditProviderError("socialtap", "rate_limit", "x", 429, { retryAfterSeconds: 30 }));
    assert.deepEqual(limited, { kind: "rate_limit", retryAfterSeconds: 30 });
  });

  it("keeps the underlying network cause in the error text", () => {
    const err = new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND example.invalid"), { code: "ENOTFOUND" }) });
    assert.match(describeNetworkError(err), /fetch failed <- cause: getaddrinfo ENOTFOUND/);
    const secret = new Error("api_key=abc123 refused");
    assert.doesNotMatch(describeNetworkError(secret), /abc123/);
  });
});

describe("provider selection", () => {
  const view = (id: "arctic_shift" | "fetchlayer" | "scrapecreators", circuit: Partial<CircuitRow> = {}, blocker: string | null = null) => ({
    id, blocker, circuit: { ...closed, ...circuit },
  });
  const open = { circuitState: "OPEN", consecutiveFailures: 3, cooldownUntil: new Date(NOW.getTime() + 5 * MIN) };
  const halfOpen = { circuitState: "OPEN", consecutiveFailures: 3, cooldownUntil: new Date(NOW.getTime() - 1) };
  const opts = { autoFailover: true, autoFailback: true };

  it("serves from the first healthy provider and nothing else", () => {
    const d = selectStreamProviders([view("arctic_shift"), view("fetchlayer")], opts, NOW);
    assert.equal(d.serve, "arctic_shift");
    assert.equal(d.probe, null);
  });
  it("fails over past an open circuit and probes the recovering primary", () => {
    assert.equal(selectStreamProviders([view("arctic_shift", open), view("fetchlayer")], opts, NOW).serve, "fetchlayer");
    const d = selectStreamProviders([view("arctic_shift", halfOpen), view("fetchlayer")], opts, NOW);
    assert.equal(d.serve, "fetchlayer");
    assert.equal(d.probe, "arctic_shift");
    const noFailback = selectStreamProviders([view("arctic_shift", halfOpen), view("fetchlayer")], { ...opts, autoFailback: false }, NOW);
    assert.equal(noFailback.probe, null);
  });
  it("pauses (and says until when) when nothing is eligible", () => {
    const d = selectStreamProviders([view("arctic_shift", open), view("fetchlayer", {}, "paid-providers-disabled")], opts, NOW);
    assert.equal(d.paused, true);
    assert.equal(d.retryAt, open.cooldownUntil.toISOString());
  });
  it("without automatic failover only the first eligible provider may run", () => {
    const d = selectStreamProviders([view("arctic_shift", open), view("fetchlayer")], { ...opts, autoFailover: false }, NOW);
    assert.equal(d.paused, true);
  });
});

describe("shared paid budget", () => {
  const config = buildRedditSourcesConfig({ ...PAID_ENV, REDDIT_MONTHLY_BUDGET_USD: "0.01", FETCHLAYER_COST_PER_UNIT_USD: "0.002" });

  it("cannot be overrun by concurrent reservations", async () => {
    const ledger = createMemorySpendLedger(config);
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, () => ledger.reserve({ provider: "fetchlayer", operation: "test", units: 1, now: NOW })),
    );
    const granted = attempts.filter((a) => a.status === "fulfilled").length;
    assert.equal(granted, 5, "$0.01 / $0.002 = exactly five pages");
    const summary = await ledger.summary("2026-12");
    assert.ok(summary.committedUsd <= 0.01 + 1e-9);
    assert.equal(summary.level, "blocked");
  });

  it("refuses everything while paid providers are switched off", async () => {
    const off = buildRedditSourcesConfig({ FETCHLAYER_ENABLED: "true", FETCHLAYER_API_KEY: "k" });
    const ledger = createMemorySpendLedger(off);
    await assert.rejects(ledger.reserve({ provider: "fetchlayer", operation: "t", units: 1, now: NOW }), BudgetExceededError);
  });

  it("settles the provider-reported charge and releases failed pages", async () => {
    const roomy = buildRedditSourcesConfig({ ...PAID_ENV, REDDIT_MONTHLY_BUDGET_USD: "80" });
    const ledger = createMemorySpendLedger(roomy);
    const gate = createSpendGate({ ledger, config: roomy, provider: "fetchlayer", operation: "t" });
    const a = await gate.reserve(1);
    await gate.settle(a, { units: 0, providerReportedUsd: 0 });
    const b = await gate.reserve(1);
    await gate.release(b, "failed");
    const summary = await ledger.summary(new Date().toISOString().slice(0, 7));
    assert.equal(summary.committedUsd, 0);
  });
});

describe("prepaid credit enforcement", () => {
  const AS_OF = "2026-12-01T00:00:00Z";
  const funded = (env: Record<string, string> = {}) =>
    buildRedditSourcesConfig({ ...PAID_ENV, REDDIT_MONTHLY_BUDGET_USD: "80", ...env });
  const reserve = (ledger: ReturnType<typeof createMemorySpendLedger>, provider: "fetchlayer" | "socialtap" = "fetchlayer") =>
    ledger.reserve({ provider, operation: "t", units: 1, now: NOW });
  const scopeOf = (err: unknown) => (err instanceof BudgetExceededError ? err.scope : "other");
  const SOCIALTAP = {
    SOCIALTAP_ENABLED: "true",
    SOCIALTAP_API_KEY: "st",
    SOCIALTAP_PREPAID_CREDITS: "100",
    SOCIALTAP_PREPAID_CREDITS_AS_OF: AS_OF,
  };

  it("a credit-funded provider without declared, anchored credits is not activated", () => {
    const none = buildRedditSourcesConfig({ REDDIT_PAID_PROVIDERS_ENABLED: "true", FETCHLAYER_ENABLED: "true", FETCHLAYER_API_KEY: "k" });
    assert.equal(configurationBlocker(none, "fetchlayer"), "no-prepaid-credits");
    const { FETCHLAYER_PREPAID_CREDITS_AS_OF: _drop, ...noAnchor } = PAID_ENV;
    assert.equal(configurationBlocker(buildRedditSourcesConfig(noAnchor), "fetchlayer"), "prepaid-credits-unanchored");
    assert.throws(() => buildRedditSourcesConfig({ ...PAID_ENV, FETCHLAYER_PREPAID_CREDITS_AS_OF: "yesterday" }), RedditSourcesConfigError);
    assert.equal(configurationBlocker(funded(), "fetchlayer"), null);
  });

  it("the ledger itself refuses a provider that is not activated, whatever the caller checked", async () => {
    const none = buildRedditSourcesConfig({ REDDIT_PAID_PROVIDERS_ENABLED: "true", FETCHLAYER_ENABLED: "true", FETCHLAYER_API_KEY: "k" });
    await assert.rejects(reserve(createMemorySpendLedger(none)), (e) => scopeOf(e) === "disabled");
    const { FETCHLAYER_API_KEY: _key, ...noKey } = PAID_ENV;
    await assert.rejects(reserve(createMemorySpendLedger(buildRedditSourcesConfig(noKey))), (e) => scopeOf(e) === "disabled");
  });

  it("refuses a request the remaining credits cannot cover (insufficient credits)", async () => {
    const ledger = createMemorySpendLedger(funded({ FETCHLAYER_PREPAID_CREDITS: "3" }));
    await assert.rejects(
      ledger.reserve({ provider: "fetchlayer", operation: "t", units: 4, now: NOW }),
      (e) => scopeOf(e) === "credits",
    );
    for (let i = 0; i < 3; i += 1) await reserve(ledger);
    await assert.rejects(reserve(ledger), (e) => scopeOf(e) === "credits");
    const balance = await ledger.credits("fetchlayer", NOW);
    assert.equal(balance.remaining, 0);
    assert.equal(balance.reserved, 3);
  });

  it("concurrent reservations cannot overdraw credits, even with budget to spare", async () => {
    const ledger = createMemorySpendLedger(funded({ FETCHLAYER_PREPAID_CREDITS: "5" }));
    const attempts = await Promise.allSettled(Array.from({ length: 20 }, () => reserve(ledger)));
    assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 5);
    assert.ok(attempts.every((a) => a.status === "fulfilled" || scopeOf(a.reason) === "credits"));
    assert.equal((await ledger.credits("fetchlayer", NOW)).remaining, 0);
  });

  it("subscription units are used before prepaid credits; only prepaid ones are charged", async () => {
    const ledger = createMemorySpendLedger(funded({ FETCHLAYER_PREPAID_CREDITS: "1", FETCHLAYER_INCLUDED_UNITS: "2" }));
    const grants = [await reserve(ledger), await reserve(ledger), await reserve(ledger)];
    assert.deepEqual(grants.map((g) => g.creditUnits), [0, 0, 1]);
    assert.equal(grants[0]!.estimatedUsd, 0);
    assert.ok(grants[2]!.estimatedUsd > 0);
    await assert.rejects(reserve(ledger), (e) => scopeOf(e) === "credits");
  });

  it("released (unbilled) reservations return their credits; settled ones do not", async () => {
    const config = funded({ FETCHLAYER_PREPAID_CREDITS: "2" });
    const ledger = createMemorySpendLedger(config);
    const gate = createSpendGate({ ledger, config, provider: "fetchlayer", operation: "t" });
    const a = await gate.reserve(1);
    await gate.settle(a, { units: 1 });
    const b = await gate.reserve(1);
    await gate.release(b, "empty page");
    const balance = await ledger.credits("fetchlayer");
    assert.equal(balance.consumed, 1);
    assert.equal(balance.remaining, 1);
  });

  it("a page that cost more than reserved draws the excess from credits", async () => {
    const config = funded({ FETCHLAYER_PREPAID_CREDITS: "10" });
    const ledger = createMemorySpendLedger(config);
    const gate = createSpendGate({ ledger, config, provider: "fetchlayer", operation: "t" });
    const r = await gate.reserve(1);
    const usd = await gate.settle(r, { units: 3 }); // pagesScraped: 3
    assert.equal((await ledger.credits("fetchlayer")).consumed, 3);
    assert.equal(usd, Number((3 * config.providers.fetchlayer.unitPriceUsd).toFixed(6)));
    const row = ledger.rows.find((x) => x.id === r!.id)!;
    assert.equal(row.units, 3);
    assert.equal(row.credit_units, 3);
  });

  it("failed requests: definite unbilled errors are released, uncertain outcomes settled at the reservation", async () => {
    const config = funded({
      FETCHLAYER_PREPAID_CREDITS: "10",
      SCRAPECREATORS_ENABLED: "true",
      SCRAPECREATORS_API_KEY: "sc",
      SCRAPECREATORS_PREPAID_CREDITS: "10",
      SCRAPECREATORS_PREPAID_CREDITS_AS_OF: AS_OF,
    });
    const ledger = createMemorySpendLedger(config);
    const fl = createSpendGate({ ledger, config, provider: "fetchlayer", operation: "t" });
    const sc = createSpendGate({ ledger, config, provider: "scrapecreators", operation: "t" });

    // FetchLayer documents failures as free: an HTTP 500 is released.
    const r1 = await fl.reserve(1);
    assert.equal(await fl.fail(r1, new RedditProviderError("fetchlayer", "server", "HTTP 500", 500)), 0);
    // A timeout may have been billed: settled at the reserved maximum.
    const r2 = await fl.reserve(1);
    assert.equal(await fl.fail(r2, new RedditProviderError("fetchlayer", "timeout", "timed out")), r2!.estimatedUsd);
    // A 200 whose body did not parse was billed.
    const r3 = await fl.reserve(1);
    await fl.fail(r3, new RedditProviderError("fetchlayer", "invalid_response", "no items"));
    // ScrapeCreators does not say failures are free: even a 500 counts as billed.
    const r4 = await sc.reserve(1);
    assert.equal(await sc.fail(r4, new RedditProviderError("scrapecreators", "server", "HTTP 500", 500)), r4!.estimatedUsd);

    const status = (r: { id: string } | null) => ledger.rows.find((x) => x.id === r!.id)!.status;
    assert.deepEqual([status(r1), status(r2), status(r3), status(r4)], ["released", "settled", "settled", "settled"]);
    assert.equal((await ledger.credits("fetchlayer")).consumed, 2);
    assert.equal((await ledger.credits("scrapecreators")).consumed, 1);
  });

  it("a provider's 402 writes the credit balance down to zero, so no worker retries it", async () => {
    const config = funded({ FETCHLAYER_PREPAID_CREDITS: "50" });
    const ledger = createMemorySpendLedger(config);
    const gate = createSpendGate({ ledger, config, provider: "fetchlayer", operation: "t" });
    const r = await gate.reserve(1);
    await gate.fail(r, new RedditProviderError("fetchlayer", "client", "HTTP 402", 402));
    assert.equal(ledger.rows.find((x) => x.id === r!.id)!.status, "released");
    assert.equal((await ledger.credits("fetchlayer")).remaining, 0);
    await assert.rejects(gate.reserve(1), (e) => scopeOf(e) === "credits");
  });

  it("reconciles with the provider's remaining-credit figure, lowering only", async () => {
    const config = funded(SOCIALTAP);
    const ledger = createMemorySpendLedger(config);
    const gate = createSpendGate({ ledger, config, provider: "socialtap", operation: "t" });
    const r = await gate.reserve(1);
    // The ledger thinks 99 remain; the provider says 60 (spent elsewhere, or a price change).
    await gate.settle(r, { units: 1, providerRemainingCredits: 60 });
    assert.equal((await ledger.credits("socialtap")).remaining, 60);
    assert.equal(ledger.rows.find((x) => x.kind === "adjustment")!.credit_units, 39);
    // A higher figure is never trusted to raise the balance (no automatic top-up).
    assert.equal(await ledger.reconcile({ provider: "socialtap", providerRemaining: 500, note: "t" }), 0);
    assert.equal((await ledger.credits("socialtap")).remaining, 60);
  });

  it("only consumption after the declared balance's instant counts against it", async () => {
    const config = funded({ FETCHLAYER_PREPAID_CREDITS: "2", FETCHLAYER_PREPAID_CREDITS_AS_OF: "2026-12-29T14:00:00Z" });
    const ledger = createMemorySpendLedger(config);
    await ledger.reserve({ provider: "fetchlayer", operation: "t", units: 1, now: new Date("2026-12-29T13:00:00Z") });
    const balance = await ledger.credits("fetchlayer", NOW);
    assert.equal(balance.consumed + balance.reserved, 0, "the earlier row is already reflected in the declared balance");
    assert.equal(balance.remaining, 2);
  });

  it("the shared monthly budget binds across providers even with credits left", async () => {
    const config = funded({
      ...SOCIALTAP,
      REDDIT_MONTHLY_BUDGET_USD: "0.004",
      FETCHLAYER_COST_PER_UNIT_USD: "0.002",
      SOCIALTAP_COST_PER_UNIT_USD: "0.002",
    });
    const ledger = createMemorySpendLedger(config);
    await reserve(ledger, "fetchlayer");
    await reserve(ledger, "fetchlayer");
    await assert.rejects(reserve(ledger, "socialtap"), (e) => scopeOf(e) === "global");
  });

  it("an exhausted provider is skipped and the next eligible provider serves", async () => {
    const config = funded({ ...SOCIALTAP, FETCHLAYER_PREPAID_CREDITS: "1" });
    const ledger = createMemorySpendLedger(config);
    const resource = { community: "wallstreetbets", stream: "POSTS" as const, threadId: "" };
    const readRow = async (_c: string, _s: string, _t?: string, provider?: string) =>
      cursor(provider === "arctic_shift" ? { circuitState: "OPEN", consecutiveFailures: 4, cooldownUntil: new Date(NOW.getTime() + MIN) } : {});
    const before = await planStream(resource, { now: NOW, config, ledger, readRow });
    assert.deepEqual(before.runs, [{ source: "fetchlayer", role: "serve" }]);
    await reserve(ledger, "fetchlayer");
    const after = await planStream(resource, { now: NOW, config, ledger, readRow });
    assert.ok(after.decision.skipped.some((s) => s.id === "fetchlayer" && s.reason === "prepaid-credits-exhausted"));
    assert.deepEqual(after.runs, [{ source: "socialtap", role: "serve" }]);
  });

  it("a failed later page is settled conservatively inside the walk", async () => {
    const config = funded({ FETCHLAYER_PREPAID_CREDITS: "10" });
    const ledger = createMemorySpendLedger(config);
    const gate = createSpendGate({ ledger, config, provider: "fetchlayer", operation: "walk" });
    const at = (m: number) => new Date(NOW.getTime() - m * MIN);
    const result = await walkDescending({
      provider: "fetchlayer",
      window: { after: at(120), before: NOW },
      maxPages: 3,
      gate,
      fetchPage: async (_cursor, index) => {
        if (index === 1) throw new RedditProviderError("fetchlayer", "timeout", "timed out");
        return { records: [{ id: "p1", createdAt: at(5), item: null, removed: false }], nextCursor: "c1", units: 1 };
      },
    });
    assert.equal(result.pages, 1);
    assert.match(result.stopReason ?? "", /page 2 failed/);
    const balance = await ledger.credits("fetchlayer");
    assert.equal(balance.consumed, 2, "the settled page and the uncertain timeout");
    assert.equal(balance.reserved, 0, "no reservation is left dangling");
  });
});

describe("coverage planning", () => {
  it("recovers the latest 48 hours first, newest first", () => {
    const to = NOW;
    const from = new Date(NOW.getTime() - 5 * 24 * 60 * MIN);
    const ranges = planMissingRanges({ from, to, complete: [] });
    assert.equal(ranges[0]!.priority, 0);
    assert.equal(ranges[0]!.end.getTime(), NOW.getTime());
    assert.equal(ranges[0]!.start.getTime(), NOW.getTime() - 48 * 60 * MIN);
    assert.equal(ranges[1]!.priority, 1);
  });
  it("subtracts what is already covered", () => {
    assert.deepEqual(subtractIntervals({ start: 0, end: 100 }, [{ start: 10, end: 20 }, { start: 15, end: 40 }]), [
      { start: 0, end: 10 },
      { start: 40, end: 100 },
    ]);
  });
  it("reports a descending walk's unreached range as a gap, never as coverage", () => {
    const window = { after: new Date(NOW.getTime() - 60 * MIN), before: NOW };
    const walked = resultCoverage(window, {
      items: [], lagSeconds: null, hasMore: false, newestSeenAt: NOW, order: "desc",
      reachedWindowStart: false, oldestSeenAt: new Date(NOW.getTime() - 20 * MIN), receivedCount: 25, stopReason: "page budget",
    });
    assert.equal(walked.start, NOW.getTime() - 20 * MIN);
    assert.deepEqual(walked.gap, { start: window.after.getTime(), end: NOW.getTime() - 20 * MIN, reason: "page budget" });
    const empty = resultCoverage(window, { items: [], lagSeconds: null, order: "desc", receivedCount: 0, reachedWindowStart: false });
    assert.equal(empty.end - empty.start, 0, "zero rows without a server bound prove nothing");
  });
});

describe("descending walk", () => {
  const rec = (id: string, minutesAgo: number): ParsedRecord => ({
    id, createdAt: new Date(NOW.getTime() - minutesAgo * MIN), item: null, removed: false,
  });
  const freeGate: SpendGate = { paid: false, async reserve() { return null; }, async settle() { return 0; }, async fail() { return 0; }, async release() {}, chargedUsd: 0 };
  const window = { after: new Date(NOW.getTime() - 30 * MIN), before: NOW };

  it("stops as soon as it crosses the window start", async () => {
    const pages: DescPage[] = [
      { records: [rec("a", 1), rec("b", 10)], nextCursor: "c1", units: 1 },
      { records: [rec("c", 20), rec("d", 40)], nextCursor: "c2", units: 1 },
      { records: [rec("e", 50)], nextCursor: "c3", units: 1 },
    ];
    let calls = 0;
    const r = await walkDescending({ provider: "fetchlayer", window, maxPages: 10, gate: freeGate, fetchPage: async () => pages[calls++]! });
    assert.equal(calls, 2);
    assert.equal(r.reachedWindowStart, true);
    assert.equal(r.receivedCount, 4);
  });
  it("detects a repeated provider cursor as invalid pagination", async () => {
    const r = await walkDescending({
      provider: "fetchlayer", window, maxPages: 10, gate: freeGate,
      fetchPage: async () => ({ records: [rec("a", 1)], nextCursor: "same", units: 1 }),
    });
    assert.equal(r.paginationValid, false);
    assert.equal(r.reachedWindowStart, false);
  });
  it("keeps earlier pages when a later page fails, and throws when the first does", async () => {
    let n = 0;
    const partial = await walkDescending({
      provider: "fetchlayer", window, maxPages: 5, gate: freeGate,
      fetchPage: async () => {
        n += 1;
        if (n === 2) throw new Error("boom");
        return { records: [rec("a", 1)], nextCursor: "next", units: 1 };
      },
    });
    assert.equal(partial.pages, 1);
    assert.match(partial.stopReason ?? "", /page 2 failed/);
    await assert.rejects(walkDescending({ provider: "fetchlayer", window, maxPages: 5, gate: freeGate, fetchPage: async () => { throw new Error("down"); } }), /down/);
  });
  it("refuses to send a page the budget does not cover", async () => {
    let sent = 0;
    const refusing: SpendGate = { ...freeGate, paid: true, async reserve() { throw new BudgetExceededError("global", "budget blocked"); } };
    await assert.rejects(
      walkDescending({ provider: "fetchlayer", window, maxPages: 3, gate: refusing, fetchPage: async () => { sent += 1; return { records: [], nextCursor: null, units: 0 }; } }),
      BudgetExceededError,
    );
    assert.equal(sent, 0, "no request leaves without a reservation");
  });
});

describe("live adapters (mocked HTTP)", () => {
  const realFetch = globalThis.fetch;
  let calls: { url: string; init: RequestInit | undefined }[] = [];
  const respond = (body: unknown, status = 200) => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
  };
  const freeGate: SpendGate = { paid: false, async reserve() { return null; }, async settle() { return 0; }, async fail() { return 0; }, async release() {}, chargedUsd: 0 };
  const request = (stream: "POSTS" | "COMMENTS", threadId = "") => ({
    community: "wallstreetbets", stream, threadId, maxResults: 100, maxPages: 2, gate: freeGate,
    window: { after: new Date(NOW.getTime() - 30 * MIN), before: new Date(NOW.getTime() + MIN) },
  });

  beforeEach(() => {
    calls = [];
    __setRuntimeConfigForTests(["wallstreetbets"]);
    setRedditSourcesConfigForTests(buildRedditSourcesConfig(PAID_ENV));
    process.env.FETCHLAYER_API_KEY = "fl-test-key";
    process.env.SCRAPECREATORS_API_KEY = "sc-test-key";
    process.env.SOCIALTAP_API_KEY = "st-test-key";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    setRedditSourcesConfigForTests(undefined);
    delete process.env.FETCHLAYER_API_KEY;
    delete process.env.SCRAPECREATORS_API_KEY;
    delete process.env.SOCIALTAP_API_KEY;
  });

  it("FetchLayer: POST /community-posts with createdAfter and sort=new, Bearer auth", async () => {
    respond({
      items: [
        { id: "1abc", fullname: "t3_1abc", title: "GME to the moon", bodyText: "$GME calls", author: "u1", createdAt: new Date(NOW.getTime() - 5 * MIN).toISOString(), score: 10, commentCount: 3, permalink: "/r/wallstreetbets/comments/1abc/x/", removed: false },
        { id: "1abd", fullname: "t3_1abd", title: "[removed]", bodyText: "[removed]", author: null, createdAt: new Date(NOW.getTime() - 6 * MIN).toISOString(), score: 1, commentCount: 0, removed: true },
      ],
      nextCursor: null,
      pagesScraped: 1,
    });
    const r = await fetchLayerAdapter.fetch(request("POSTS"));
    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.url, "https://api.fetchlayer.dev/reddit/community-posts");
    assert.equal(call.init?.method, "POST");
    assert.equal((call.init?.headers as Record<string, string>).Authorization, "Bearer fl-test-key");
    const body = JSON.parse(String(call.init?.body));
    assert.equal(body.subreddit, "wallstreetbets");
    assert.equal(body.sort, "new");
    assert.match(body.createdAfter, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0]!.provider, "fetchlayer");
    assert.equal(r.items[0]!.redditId, "t3_1abc");
    assert.deepEqual(r.removedRedditIds, ["1abd"]);
    assert.equal(r.reachedWindowStart, true, "createdAfter bounds the listing server-side");
  });

  it("FetchLayer: an empty page is settled at the credits it reports, not as free", async () => {
    // Live 2027-01-02: an empty /community-posts page billed 1 credit (pagesScraped: 1).
    const settled: number[] = [];
    const recording: SpendGate = { ...freeGate, async settle(_r, actual) { settled.push(actual.units); return 0; } };
    respond({ items: [], nextCursor: null, pagesScraped: 1 });
    await fetchLayerAdapter.fetch({ ...request("POSTS"), gate: recording });
    assert.deepEqual(settled, [1]);
  });

  it("FetchLayer: a body without the documented array is invalid_response, not 'no data'", async () => {
    respond({ posts: [] });
    await assert.rejects(fetchLayerAdapter.fetch(request("POSTS")), (e: unknown) => (e as RedditProviderError).kind === "invalid_response");
  });

  it("FetchLayer: 402 is classified as exhausted credits", async () => {
    respond({ error: "insufficient credits", status: 402, code: "insufficient_credits", retryable: false, requestId: "r" }, 402);
    await assert.rejects(fetchLayerAdapter.fetch(request("COMMENTS")), (e: unknown) => classifyFailure(e).kind === "credits_exhausted");
  });

  it("ScrapeCreators: GET /v1/reddit/subreddit with x-api-key", async () => {
    respond({ success: true, credits_charged: 1, posts: [{ id: "1xyz", name: "t3_1xyz", title: "TSLA puts", selftext: "", author: "a", score: 4, num_comments: 2, created_utc: Math.floor(NOW.getTime() / 1000) - 60, permalink: "/r/wallstreetbets/comments/1xyz/t/" }], after: null });
    const r = await scrapeCreatorsAdapter.fetch(request("POSTS"));
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, "/v1/reddit/subreddit");
    assert.equal(url.searchParams.get("sort"), "new");
    assert.equal((calls[0]!.init?.headers as Record<string, string>)["x-api-key"], "sc-test-key");
    assert.equal(r.items[0]!.provider, "scrapecreators");
  });

  it("SocialTap and ScrapeCreators refuse a subreddit-wide comment feed they do not have", async () => {
    respond({});
    await assert.rejects(socialTapAdapter.fetch(request("COMMENTS")), /contract unverified/);
    await assert.rejects(scrapeCreatorsAdapter.fetch(request("COMMENTS")), /contract unverified/);
    assert.equal(calls.length, 0);
  });

  it("PullPush never builds a request", async () => {
    respond({});
    await assert.rejects(pullPushAdapter.fetch(request("POSTS")), /contract unverified/);
    assert.equal(calls.length, 0);
  });

  it("refuses a paid request without a spend gate", async () => {
    respond({ items: [] });
    await assert.rejects(
      fetchForSource({
        decision: { source: "fetchlayer", reason: "primary-benched", isProbe: false },
        resource: { community: "wallstreetbets", stream: "POSTS", threadId: "" },
        maxResults: 25,
        window: { after: NOW, before: NOW },
      }),
      BudgetExceededError,
    );
    assert.equal(calls.length, 0);
  });
});

describe("stream planning", () => {
  afterEach(() => {
    setRedditSourcesConfigForTests(undefined);
    setSpendLedgerForTests(null);
  });
  const resource = { community: "wallstreetbets", stream: "POSTS" as const, threadId: "" };

  it("default configuration: the archive alone, no paid provider, no Mindcase", async () => {
    const config = buildRedditSourcesConfig({});
    const plan = await planStream(resource, { now: NOW, config, ledger: null, readRow: async () => cursor() });
    assert.deepEqual(plan.runs, [{ source: "arctic_shift", role: "serve" }]);
    assert.ok(plan.decision.skipped.some((s) => s.id === "fetchlayer" && s.reason === "disabled"));
    assert.ok(plan.decision.skipped.some((s) => s.id === "pullpush" && s.reason === "disabled"));
  });

  it("fails over to an enabled, funded paid provider and probes the archive when it cools down", async () => {
    const config = buildRedditSourcesConfig(PAID_ENV);
    const ledger = createMemorySpendLedger(config);
    const rows: Record<string, Partial<SyncCursor>> = {
      arctic_shift: { circuitState: "OPEN", consecutiveFailures: 4, cooldownUntil: new Date(NOW.getTime() + MIN) },
    };
    const readRow = async (_c: string, _s: string, _t?: string, provider?: string) => cursor(rows[provider ?? ""] ?? {});
    const failover = await planStream(resource, { now: NOW, config, ledger, readRow });
    assert.deepEqual(failover.runs, [{ source: "fetchlayer", role: "serve" }]);

    rows.arctic_shift = { circuitState: "OPEN", consecutiveFailures: 4, cooldownUntil: new Date(NOW.getTime() - MIN) };
    const probing = await planStream(resource, { now: NOW, config, ledger, readRow });
    assert.deepEqual(probing.runs, [
      { source: "arctic_shift", role: "probe" },
      { source: "fetchlayer", role: "serve" },
    ]);
  });

  it("pauses instead of paying once the monthly budget is exhausted", async () => {
    const config = buildRedditSourcesConfig({ ...PAID_ENV, REDDIT_MONTHLY_BUDGET_USD: "0.002", FETCHLAYER_COST_PER_UNIT_USD: "0.002" });
    const ledger = createMemorySpendLedger(config);
    await ledger.reserve({ provider: "fetchlayer", operation: "t", units: 1, now: NOW });
    const readRow = async (_c: string, _s: string, _t?: string, provider?: string) =>
      cursor(provider === "arctic_shift" ? { circuitState: "OPEN", consecutiveFailures: 4, cooldownUntil: new Date(NOW.getTime() + MIN) } : {});
    const plan = await planStream(resource, { now: NOW, config, ledger, readRow });
    assert.equal(plan.paused, true);
    assert.ok(plan.decision.skipped.some((s) => s.id === "fetchlayer" && s.reason === "monthly-budget-exhausted"));
  });

  it("canonical ids match across t1_/t3_ and bare forms", () => {
    assert.equal(canonicalRedditId("t3_1ABC"), "1abc");
    assert.equal(canonicalRedditId("1abc"), "1abc");
    assert.equal(canonicalRedditId("t1_x9z"), "x9z");
    assert.equal(canonicalRedditId(""), null);
    assert.equal(canonicalRedditId("../etc"), null);
  });
});
