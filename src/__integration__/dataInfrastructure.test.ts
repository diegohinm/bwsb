import "./requireTestDatabase.js";
// Writes fixed ids and counts rows: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { after, test } from "node:test";

import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { saveSocialItems } from "../repositories/socialSnapshots.repository.js";
import { partitionNew } from "../services/reddit/redditSync.service.js";
import { planRecovery, retentionFloor } from "../services/reddit/historicalRecovery.service.js";
import { BudgetExceededError, createPrismaSpendLedger, createSpendGate } from "../services/reddit/sources/budget.js";
import { RedditProviderError } from "../providers/reddit/providerErrors.js";
import { latestCompleteCoverageEnd, recordCoverage } from "../services/reddit/sources/coverage.js";
import { buildRedditSourcesConfig, setRedditSourcesConfigForTests } from "../services/reddit/sources/sourceConfig.js";
import { runDataRetention } from "../services/retention/dataRetention.service.js";
import { predictions } from "../services/arena/predictions.js";
import type { Request } from "express";
import type { SocialPostItem } from "../services/social/socialData.types.js";
import { useTestRedditPolicy } from "../services/social/__tests__/redditPolicyFixture.js";

// The Banbet feed below is a public Reddit-derived surface: it runs under an
// explicit policy that permits arctic_shift (the production default shows none).
const restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"], corpus: ["arctic_shift"] });

after(async () => {
  setRedditSourcesConfigForTests(undefined);
  restorePolicy();
  await disconnectPrisma();
});

function comment(id: string, redditId: string, provider: SocialPostItem["provider"], postedAt: Date, text = "GME calls"): SocialPostItem {
  return {
    id, provider, source: provider, subreddit: "wallstreetbets", type: "comment", text,
    createdAt: postedAt.toISOString(), tickers: [], sentiment: "neutral", stance: "neutral",
    confidence: 0, isScreenshot: false, redditId, postExternalId: "1abc",
  } as SocialPostItem;
}

/** A funded FetchLayer whose declared balance was read an hour ago. */
function fundedConfig(env: Record<string, string> = {}) {
  return buildRedditSourcesConfig({
    REDDIT_PAID_PROVIDERS_ENABLED: "true",
    FETCHLAYER_ENABLED: "true",
    FETCHLAYER_API_KEY: "test",
    FETCHLAYER_PREPAID_CREDITS: "1000",
    FETCHLAYER_PREPAID_CREDITS_AS_OF: new Date(Date.now() - 3_600_000).toISOString(),
    ...env,
  });
}

async function emptyLedger() {
  await prisma.$executeRaw`DELETE FROM reddit_provider_spend`;
}

test("the paid ledger cannot be overrun by concurrent workers (advisory lock)", async () => {
  await emptyLedger();
  const config = fundedConfig({ REDDIT_MONTHLY_BUDGET_USD: "0.01", FETCHLAYER_COST_PER_UNIT_USD: "0.002" });
  // Two independent ledger instances = two worker processes sharing one database.
  const a = createPrismaSpendLedger(config);
  const b = createPrismaSpendLedger(config);
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).reserve({ provider: "fetchlayer", operation: "it", units: 1 })),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
  const period = new Date().toISOString().slice(0, 7);
  const summary = await a.summary(period);
  assert.ok(summary.committedUsd <= 0.01 + 1e-9, `committed ${summary.committedUsd}`);
  assert.equal(summary.level, "blocked");
});

test("prepaid credits persist: concurrent workers cannot overdraw them and a restart cannot reset them", async () => {
  await emptyLedger();
  const config = fundedConfig({ FETCHLAYER_PREPAID_CREDITS: "5", REDDIT_MONTHLY_BUDGET_USD: "80" });
  const a = createPrismaSpendLedger(config);
  const b = createPrismaSpendLedger(config);
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).reserve({ provider: "fetchlayer", operation: "it", units: 1 })),
  );
  const granted = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  assert.equal(granted.length, 5, "five credits, five pages");
  assert.ok(results.every((r) => r.status === "fulfilled" || (r.reason instanceof BudgetExceededError && r.reason.scope === "credits")));

  // Two pages billed, one released (failed, unbilled), two still in flight.
  await a.settle(granted[0]!.id, { actualUsd: 0.002, basis: "provider_units", units: 1 });
  await a.settle(granted[1]!.id, { actualUsd: 0.002, basis: "provider_units", units: 1 });
  await a.release(granted[2]!.id, "HTTP 500");

  // A restarted worker: a fresh ledger instance reads the persisted rows.
  const restarted = createPrismaSpendLedger(config);
  const balance = await restarted.credits("fetchlayer");
  assert.deepEqual(
    { consumed: balance.consumed, reserved: balance.reserved, remaining: balance.remaining },
    { consumed: 2, reserved: 2, remaining: 1 },
  );
  await restarted.reserve({ provider: "fetchlayer", operation: "it", units: 1 });
  await assert.rejects(
    restarted.reserve({ provider: "fetchlayer", operation: "it", units: 1 }),
    (e: unknown) => e instanceof BudgetExceededError && e.scope === "credits",
  );
});

test("credit reconciliation and uncertain billing are persisted conservatively", async () => {
  await emptyLedger();
  const config = fundedConfig({ FETCHLAYER_PREPAID_CREDITS: "100", REDDIT_MONTHLY_BUDGET_USD: "80" });
  const ledger = createPrismaSpendLedger(config);
  const gate = createSpendGate({ ledger, config, provider: "fetchlayer", operation: "it" });

  const timedOut = await gate.reserve(1);
  await gate.fail(timedOut, new RedditProviderError("fetchlayer", "timeout", "timed out"));
  const serverError = await gate.reserve(1);
  await gate.fail(serverError, new RedditProviderError("fetchlayer", "server", "HTTP 500", 500));
  const rows = await prisma.$queryRaw<{ id: string; status: string; basis: string; credit_units: number }[]>`
    SELECT id::text, status, basis, credit_units FROM reddit_provider_spend WHERE kind = 'reservation'`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(byId.get(timedOut!.id)?.status, "settled");
  assert.equal(byId.get(timedOut!.id)?.basis, "uncertain");
  assert.equal(byId.get(timedOut!.id)?.credit_units, 1);
  assert.equal(byId.get(serverError!.id)?.status, "released");

  // The provider's own figure is lower than ours: written down, never up.
  assert.equal(await ledger.reconcile({ provider: "fetchlayer", providerRemaining: 40, note: "it" }), 59);
  assert.equal((await ledger.credits("fetchlayer")).remaining, 40);
  assert.equal(await ledger.reconcile({ provider: "fetchlayer", providerRemaining: 90, note: "it" }), 0);

  // A 402 from the provider: released, and the balance is written down to zero.
  const refused = await gate.reserve(1);
  await gate.fail(refused, new RedditProviderError("fetchlayer", "client", "HTTP 402", 402));
  assert.equal((await ledger.credits("fetchlayer")).remaining, 0);
  await assert.rejects(gate.reserve(1), (e: unknown) => e instanceof BudgetExceededError && e.scope === "credits");
});

test("historical recovery cannot plan anything older than the retention window", async () => {
  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_DAYS: "30" }));
  const now = new Date();
  const floor = retentionFloor(now);
  const plan = await planRecovery({
    subreddit: "wallstreetbets", contentType: "POSTS",
    from: new Date(now.getTime() - 60 * 86_400_000), to: now, now,
  });
  assert.equal(plan.clampedToRetention, true);
  assert.equal(plan.from.getTime(), floor.getTime());
  assert.ok(plan.ranges.every((r) => r.start.getTime() >= floor.getTime()), "no range below the floor");

  const ancient = await planRecovery({
    subreddit: "wallstreetbets", contentType: "POSTS",
    from: new Date(now.getTime() - 90 * 86_400_000), to: new Date(now.getTime() - 45 * 86_400_000), now,
  });
  assert.deepEqual(ancient.ranges, [], "a window entirely past retention plans nothing");
  assert.equal(ancient.estRequests, 0);
});

test("retention keeps known coverage gaps for a year, so recovery can still find them", async () => {
  await prisma.$executeRaw`DELETE FROM reddit_coverage_intervals WHERE end_at < now() - interval '30 days'`;
  const day = 86_400_000;
  const at = (days: number) => new Date(Date.now() - days * day);
  const row = (provider: string, endDays: number, status: "complete" | "partial" | "missing") =>
    recordCoverage({
      subreddit: "wallstreetbets", contentType: "POSTS", provider,
      startAt: new Date(at(endDays).getTime() - 600_000), endAt: at(endDays), status,
    });
  await row("cov_complete_40", 40, "complete");
  await row("cov_missing_40", 40, "missing");
  await row("cov_partial_40", 40, "partial");
  await row("cov_missing_400", 400, "missing");

  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_BATCH_SIZE: "10" }));
  const dry = await runDataRetention();
  assert.equal(dry.tables.find((x) => x.table === "reddit_coverage_intervals")!.eligibleRows, 2,
    "the old complete row and the gap older than a year");

  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_ENABLED: "true", REDDIT_RETENTION_BATCH_SIZE: "10" }));
  await runDataRetention();
  const left = await prisma.redditCoverageInterval.findMany({
    where: { provider: { startsWith: "cov_" } }, select: { provider: true }, orderBy: { provider: "asc" },
  });
  assert.deepEqual(left.map((x) => x.provider), ["cov_missing_40", "cov_partial_40"]);
});

test("one Reddit item stored once across providers (canonical id index + dedup)", async () => {
  const at = new Date(Date.now() - 3_600_000);
  await saveSocialItems([comment("k1aaa", "t1_k1aaa", "arctic_shift", at)]);
  // Same comment from another provider under another external id and id spelling.
  const dup = comment("mc-hash-1", "k1aaa", "mindcase", at);
  const { fresh } = await partitionNew([dup], "COMMENTS");
  assert.equal(fresh.length, 0, "the bare and t1_ spellings are the same item");
  // Even a write that bypasses dedup is refused by the unique index and skipped.
  const saved = await saveSocialItems([dup]);
  assert.equal(saved.comments, 0);
  const n = await prisma.socialComments.count({ where: { OR: [{ externalId: "k1aaa" }, { externalId: "mc-hash-1" }] } });
  assert.equal(n, 1);
});

test("coverage is recorded and read back across providers", async () => {
  const end = new Date(Date.now() - 60_000);
  await recordCoverage({
    subreddit: "wallstreetbets", contentType: "COMMENTS", provider: "fetchlayer",
    startAt: new Date(end.getTime() - 600_000), endAt: end, status: "complete",
  });
  const latest = await latestCompleteCoverageEnd("wallstreetbets", "COMMENTS");
  assert.equal(latest?.toISOString(), end.toISOString());
});

test("retention: dry run counts only; enabled run deletes in batches, banbet-linked content included, and keeps the normalized record", async () => {
  const old = new Date(Date.now() - 40 * 86_400_000);
  const plainIds = Array.from({ length: 12 }, (_, i) => `oldplain${i}`);
  await saveSocialItems([
    ...plainIds.map((id) => comment(id, `t1_${id}`, "arctic_shift", old)),
    comment("oldbet1", "t1_oldbet1", "arctic_shift", old, "!banbet GME 100 7d"),
    comment("oldverdict1", "t1_oldverdict1", "arctic_shift", old, "BanBet Lost"),
  ]);
  await prisma.$executeRaw`INSERT INTO wsb_banbets
    (username_hash, ticker, operator, target_price, side, status, created_at, expires_at, confirmation, reddit_comment_id,
     outcome_comment_id, outcome_url, provider, source)
    VALUES ('ret_test', 'GME', '>', 100, 'bull', 'lost', now() - interval '40 days', now() - interval '33 days', 'confirmed', 't1_oldbet1',
     'oldverdict1', 'https://www.reddit.com/r/wallstreetbets/comments/1abc/_/oldverdict1/', 'arctic_shift', 'banbet_bot'),
    -- The same kind of record with no provenance: nobody granted its display.
    ('ret_test_unlabeled', 'GME', '>', 100, 'bull', 'lost', now() - interval '40 days', now() - interval '33 days', 'confirmed', 't1_oldbet2',
     'oldverdict2', 'https://www.reddit.com/r/wallstreetbets/comments/1abc/_/oldverdict2/', NULL, NULL)`;
  await recordCoverage({
    subreddit: "wallstreetbets", contentType: "COMMENTS", provider: "arctic_shift",
    startAt: new Date(old.getTime() - 600_000), endAt: old, status: "complete",
  });
  const allIds = [...plainIds, "oldbet1", "oldverdict1"];

  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_BATCH_SIZE: "10" }));
  const dry = await runDataRetention();
  assert.equal(dry.dryRun, true);
  const comments = dry.tables.find((t) => t.table === "social_comments")!;
  assert.equal(comments.eligibleRows, 14, "a Banbet reference does not keep complete Reddit content");
  assert.equal(comments.preservedRows, 0);
  assert.equal(comments.deletedRows, 0);
  const coverage = dry.tables.find((t) => t.table === "reddit_coverage_intervals")!;
  assert.equal(coverage.eligibleRows, 1, "only the interval that ended before the cutoff");
  assert.equal(coverage.deletedRows, 0);
  assert.equal(await prisma.socialComments.count({ where: { externalId: { in: allIds } } }), 14);

  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_ENABLED: "true", REDDIT_RETENTION_BATCH_SIZE: "10", REDDIT_RETENTION_MAX_BATCHES: "10" }));
  const real = await runDataRetention();
  const deleted = real.tables.find((t) => t.table === "social_comments")!;
  assert.equal(deleted.deletedRows, 14);
  assert.equal(deleted.batches, 2, "14 rows at 10 per statement = 2 batches (the minimum batch size is 10)");
  assert.equal(await prisma.socialComments.count({ where: { externalId: { in: allIds } } }), 0);
  // The competitive record survives as normalized evidence, provenance included.
  const record = await prisma.wsbBanbets.findFirstOrThrow({
    where: { usernameHash: "ret_test" },
    select: { status: true, ticker: true, redditCommentId: true, outcomeCommentId: true, outcomeUrl: true },
  });
  assert.deepEqual(record, {
    status: "lost", ticker: "GME", redditCommentId: "t1_oldbet1", outcomeCommentId: "oldverdict1",
    outcomeUrl: "https://www.reddit.com/r/wallstreetbets/comments/1abc/_/oldverdict1/",
  });
  // …and the feed still links the verdict to the official message.
  const feed = (await predictions({ query: { type: "banbet", ticker: "GME" } } as unknown as Request)) as unknown as {
    resultUrl: string | null;
  }[];
  assert.ok(
    feed.some((b) => b.resultUrl === "https://www.reddit.com/r/wallstreetbets/comments/1abc/_/oldverdict1/"),
    "the official result link survives the comment's retention",
  );
  assert.ok(
    !feed.some((b) => b.resultUrl?.endsWith("/oldverdict2/")),
    "a record without provenance is not shown (fails closed)",
  );
  assert.equal(real.tables.find((t) => t.table === "reddit_coverage_intervals")!.deletedRows, 1);
  assert.ok(await latestCompleteCoverageEnd("wallstreetbets", "COMMENTS"), "recent coverage is kept");
  assert.equal(real.marketDryRun, true, "market retention stays a dry run unless separately enabled");
});

test("market retention keeps the minute bars an open prediction can still be resolved against", async () => {
  const day = 86_400_000;
  const now = Date.now();
  const userId = "c1000000-0000-4000-8000-00000000fe01";
  const entry = new Date(now - 45 * day); // a 60-day call opened 45 days ago
  const minute = (ticker: string, at: Date, interval = "1m") => ({
    ticker, interval, timestamp: at, open: 10, high: 11, low: 9, close: 10, volume: 100, provider: "databento",
  });
  const before = (await runDataRetention()).tables.find((t) => t.table === "market_candles")!;

  await prisma.appUsers.create({
    data: { id: userId, email: "retention_bets@example.invalid", emailNormalized: "retention_bets@example.invalid", displayName: "retention_bets" },
  });
  await prisma.yoloBets.createMany({
    data: [
      { userId, ticker: "reta", direction: "up", entryPrice: 10, entryTimestamp: entry, targetPrice: 12, expiresAt: new Date(now + 15 * day) },
      { userId, ticker: "RETC", direction: "up", entryPrice: 10, entryTimestamp: entry, targetPrice: 12, expiresAt: new Date(now - 35 * day), status: "won", resolvedAt: new Date(now - 40 * day) },
    ],
  });
  await prisma.marketCandle.createMany({
    data: [
      minute("RETA", new Date(entry.getTime() - 3_600_000)), // before the entry: nothing depends on it
      minute("RETA", new Date(entry.getTime() + 3_600_000)), // inside the open window
      minute("RETA", new Date(entry.getTime() + 2 * day)), // inside the open window
      minute("RETB", new Date(now - 40 * day)), // no bet on this ticker
      minute("RETC", new Date(now - 38 * day)), // its bet is already resolved
      minute("RETB", new Date(now - 40 * day), "1d"), // daily bars are never eligible
    ],
  });

  try {
    const after = (await runDataRetention()).tables.find((t) => t.table === "market_candles")!;
    assert.equal(after.eligibleRows - before.eligibleRows, 3, "pre-entry, no-bet and resolved-bet minutes only");
    assert.equal(after.preservedRows - before.preservedRows, 2, "the open call's window keeps its minutes");
    assert.equal(after.deletedRows, 0, "market retention stays a dry run");
    assert.equal(await prisma.marketCandle.count({ where: { ticker: { in: ["RETA", "RETB", "RETC"] } } }), 6);
  } finally {
    await prisma.marketCandle.deleteMany({ where: { ticker: { in: ["RETA", "RETB", "RETC"] } } });
    await prisma.yoloBets.deleteMany({ where: { userId } });
    await prisma.appUsers.deleteMany({ where: { email: "retention_bets@example.invalid" } });
  }
});
