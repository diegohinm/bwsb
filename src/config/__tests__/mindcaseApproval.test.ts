import assert from "node:assert/strict";
import test from "node:test";

test("legacy hybrid and fallback flags cannot authorize paid Reddit requests", async () => {
  Object.assign(process.env, {
    NODE_ENV: "test", SERVICE_ROLE: "worker",
    DATABASE_URL: "postgresql://test:test@127.0.0.1:1/testdb",
    SUPABASE_URL: "https://test.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
    REDDIT_DATA_MODE: "hybrid", REDDIT_ENABLE_MINDCASE: "true",
    REDDIT_ENABLE_ARCTIC_SHIFT: "true", MINDCASE_FALLBACK_ENABLED: "true",
    MINDCASE_SPENDING_APPROVED: "", MINDCASE_API_KEY: "test-only",
    MINDCASE_BASE_URL: "https://api.mindcase.test/api/v1",
  });
  const { env } = await import("../env.js");
  const { assertProviderCallsAllowed } = await import("../serviceRole.js");
  const { getRedditDataConfig } = await import("../redditDataConfig.js");
  assert.deepEqual(getRedditDataConfig().activeProviders, ["arctic_shift"]);
  assert.equal(env.MINDCASE_FALLBACK_ENABLED, false);
  assert.throws(() => assertProviderCallsAllowed("Mindcase"), /spending approval/);
  assert.doesNotThrow(() => assertProviderCallsAllowed("Arctic Shift"));
  assert.doesNotThrow(() => assertProviderCallsAllowed("Databento"));
  const { MindcaseProvider } = await import("../../providers/reddit/MindcaseProvider.js");
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("Unexpected network request");
  };
  try {
    const provider = new MindcaseProvider(getRedditDataConfig());
    await assert.rejects(provider.fetchPosts({ subreddit: "wallstreetbets", limit: 1 }), /spending approval/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});
