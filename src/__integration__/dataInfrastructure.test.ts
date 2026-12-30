import "./requireTestDatabase.js";
// Writes fixed ids and counts rows: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { after, test } from "node:test";

import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { saveSocialItems } from "../repositories/socialSnapshots.repository.js";
import { partitionNew } from "../services/reddit/redditSync.service.js";
import { createPrismaSpendLedger } from "../services/reddit/sources/budget.js";
import { latestCompleteCoverageEnd, recordCoverage } from "../services/reddit/sources/coverage.js";
import { buildRedditSourcesConfig, setRedditSourcesConfigForTests } from "../services/reddit/sources/sourceConfig.js";
import { runDataRetention } from "../services/retention/dataRetention.service.js";
import type { SocialPostItem } from "../services/social/socialData.types.js";

after(async () => {
  setRedditSourcesConfigForTests(undefined);
  await disconnectPrisma();
});

function comment(id: string, redditId: string, provider: SocialPostItem["provider"], postedAt: Date, text = "GME calls"): SocialPostItem {
  return {
    id, provider, source: provider, subreddit: "wallstreetbets", type: "comment", text,
    createdAt: postedAt.toISOString(), tickers: [], sentiment: "neutral", stance: "neutral",
    confidence: 0, isScreenshot: false, redditId, postExternalId: "1abc",
  } as SocialPostItem;
}

test("the paid ledger cannot be overrun by concurrent workers (advisory lock)", async () => {
  const config = buildRedditSourcesConfig({
    REDDIT_PAID_PROVIDERS_ENABLED: "true",
    FETCHLAYER_ENABLED: "true",
    FETCHLAYER_API_KEY: "test",
    REDDIT_MONTHLY_BUDGET_USD: "0.01",
    FETCHLAYER_COST_PER_UNIT_USD: "0.002",
  });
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

test("retention: dry run counts only; enabled run deletes in batches and keeps competitive records", async () => {
  const old = new Date(Date.now() - 40 * 86_400_000);
  const plainIds = Array.from({ length: 12 }, (_, i) => `oldplain${i}`);
  await saveSocialItems([
    ...plainIds.map((id) => comment(id, `t1_${id}`, "arctic_shift", old)),
    comment("oldbet1", "t1_oldbet1", "arctic_shift", old, "!banbet GME 100 7d"),
  ]);
  await prisma.$executeRaw`INSERT INTO wsb_banbets
    (username_hash, ticker, operator, target_price, side, status, created_at, expires_at, confirmation, reddit_comment_id)
    VALUES ('ret_test', 'GME', '>', 100, 'bull', 'lost', now() - interval '40 days', now() - interval '33 days', 'confirmed', 't1_oldbet1')`;
  await recordCoverage({
    subreddit: "wallstreetbets", contentType: "COMMENTS", provider: "arctic_shift",
    startAt: new Date(old.getTime() - 600_000), endAt: old, status: "complete",
  });

  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_BATCH_SIZE: "10" }));
  const dry = await runDataRetention();
  assert.equal(dry.dryRun, true);
  const comments = dry.tables.find((t) => t.table === "social_comments")!;
  assert.equal(comments.eligibleRows, 12);
  assert.equal(comments.preservedRows, 1, "the banbet's comment is preserved");
  assert.equal(comments.deletedRows, 0);
  const coverage = dry.tables.find((t) => t.table === "reddit_coverage_intervals")!;
  assert.equal(coverage.eligibleRows, 1, "only the interval that ended before the cutoff");
  assert.equal(coverage.deletedRows, 0);
  assert.equal(await prisma.socialComments.count({ where: { externalId: { in: plainIds } } }), 12);

  setRedditSourcesConfigForTests(buildRedditSourcesConfig({ REDDIT_RETENTION_ENABLED: "true", REDDIT_RETENTION_BATCH_SIZE: "10", REDDIT_RETENTION_MAX_BATCHES: "10" }));
  const real = await runDataRetention();
  const deleted = real.tables.find((t) => t.table === "social_comments")!;
  assert.equal(deleted.deletedRows, 12);
  assert.equal(deleted.batches, 2, "12 rows at 10 per statement = 2 batches (the minimum batch size is 10)");
  assert.equal(await prisma.socialComments.count({ where: { externalId: { in: plainIds } } }), 0);
  assert.equal(await prisma.socialComments.count({ where: { externalId: "oldbet1" } }), 1);
  assert.equal(real.tables.find((t) => t.table === "reddit_coverage_intervals")!.deletedRows, 1);
  assert.ok(await latestCompleteCoverageEnd("wallstreetbets", "COMMENTS"), "recent coverage is kept");
  assert.equal(real.marketDryRun, true, "market retention stays a dry run unless separately enabled");
});
