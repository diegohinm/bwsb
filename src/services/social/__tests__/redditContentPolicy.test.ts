import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import express from "express";

import {
  buildRedditContentPolicy,
  describeRedditContentPolicy,
  mostRestrictive,
  RedditContentPolicyConfigError,
  setRedditContentPolicyForTests,
} from "../../../config/redditContentPolicy.js";
import {
  analyticsAllowedFor,
  displayModeFor,
  findRawContentKeys,
  generatePreview,
  normalizeForPreview,
  presentContent,
  presentSocialItem,
  provenancesPermitting,
  provenancesWithAnalytics,
  partitionByAnalytics,
  provenanceStamp,
  redditAnalyticsPermission,
  requireCompleteRedditAnalytics,
  requireRedditAnalytics,
  requireRedditContent,
  stampPermitsAnalytics,
  resetAnalyticsPermissionCache,
  safeRedditLink,
  searchableSocialItem,
  usernamesAllowedFor,
} from "../redditContentPresentation.service.js";
import { ResponseCache } from "../../../lib/responseCache.js";
import type { SocialPostItem } from "../socialData.types.js";
import { testRedditPolicy, useTestRedditPolicy } from "./redditPolicyFixture.js";

/**
 * The Reddit content policy: what of a stored post or comment may leave the
 * API. Pure: no database, no network, no `.env` (every policy is built from an
 * explicit map).
 */

const build = (env: Record<string, string>, production = false) => buildRedditContentPolicy(env, { production });
const graphemes = (s: string) => Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(s), (x) => x.segment);

describe("policy configuration", () => {
  it("shows nothing when nothing is configured", () => {
    const policy = build({});
    assert.equal(policy.displayMode, "disabled");
    assert.equal(policy.analyticsEnabled, false);
    assert.equal(policy.fullDisplayEnabled, false);
    assert.equal(policy.expandEnabled, false);
    assert.equal(policy.enforcement, true);
    assert.equal(policy.previewMaxLength, 100);
    assert.equal(policy.retentionDays, 30);
    assert.equal(policy.externalLinks, true);
    for (const p of Object.values(policy.providers)) {
      assert.equal(p.displayMode, "disabled", p.provenance);
      assert.equal(p.analytics, false, p.provenance);
      assert.equal(p.usernames, false, p.provenance);
    }
  });

  it("refuses FULL without the explicit full-display flag, globally and per provider", () => {
    assert.throws(() => build({ REDDIT_CONTENT_DISPLAY_MODE: "full" }), RedditContentPolicyConfigError);
    assert.throws(() => build({ ARCTIC_SHIFT_CONTENT_DISPLAY_MODE: "full" }), RedditContentPolicyConfigError);
    const ok = build({ REDDIT_CONTENT_DISPLAY_MODE: "full", REDDIT_CONTENT_FULL_DISPLAY_ENABLED: "true" });
    assert.equal(ok.displayMode, "full");
  });

  it("refuses expansion unless the mode is FULL", () => {
    assert.throws(() => build({ REDDIT_CONTENT_DISPLAY_MODE: "preview", REDDIT_CONTENT_EXPAND_ENABLED: "true" }), /only valid with/);
  });

  it("refuses to turn enforcement off in production, allows it in development", () => {
    assert.throws(() => build({ REDDIT_CONTENT_POLICY_ENFORCEMENT_ENABLED: "false" }, true), /refused in production/);
    assert.equal(build({ REDDIT_CONTENT_POLICY_ENFORCEMENT_ENABLED: "false" }).enforcement, false);
  });

  it("rejects out-of-range values instead of clamping them", () => {
    assert.throws(() => build({ REDDIT_CONTENT_PREVIEW_MAX_LENGTH: "5" }), /from 20 to 500/);
    assert.throws(() => build({ REDDIT_CONTENT_PREVIEW_MAX_LENGTH: "10000" }), /from 20 to 500/);
    assert.throws(() => build({ REDDIT_CONTENT_PREVIEW_MAX_LENGTH: "abc" }), RedditContentPolicyConfigError);
    assert.throws(() => build({ REDDIT_CONTENT_DISPLAY_MODE: "everything" }), /must be one of/);
    assert.throws(() => build({ REDDIT_ANALYTICS_ENABLED: "yes" }), /true or false/);
  });

  it("lets a provider only SHORTEN the global preview length and retention", () => {
    assert.throws(() => build({ ARCTIC_SHIFT_CONTENT_PREVIEW_MAX_LENGTH: "150" }), /may only be shorter/);
    assert.throws(() => build({ ARCTIC_SHIFT_RAW_RETENTION_DAYS: "60" }), /may only be shorter/);
    const p = build({ ARCTIC_SHIFT_CONTENT_PREVIEW_MAX_LENGTH: "60", ARCTIC_SHIFT_RAW_RETENTION_DAYS: "7" });
    assert.equal(p.providers.arctic_shift.previewMaxLength, 60);
    assert.equal(p.providers.arctic_shift.rawRetentionDays, 7);
    assert.equal(p.providers.pullpush.rawRetentionDays, 30);
  });

  it("rejects a misspelt provider prefix, ignores unrelated variables", () => {
    assert.throws(() => build({ ARTIC_SHIFT_CONTENT_DISPLAY_MODE: "preview" }), /unknown provider "ARTIC_SHIFT"/);
    assert.doesNotThrow(() => build({ SOME_FEATURE_ANALYTICS_ENABLED: "true", DATABENTO_ENABLED: "true" }));
  });

  it("versions the policy: identical input, identical version; any change, a new one", () => {
    const a = build({ REDDIT_CONTENT_DISPLAY_MODE: "preview" });
    const b = build({ REDDIT_CONTENT_DISPLAY_MODE: "preview" });
    assert.equal(a.version, b.version);
    assert.match(a.version, /^[0-9a-f]{12}$/);
    assert.notEqual(a.version, build({ REDDIT_CONTENT_DISPLAY_MODE: "preview", REDDIT_CONTENT_PREVIEW_MAX_LENGTH: "80" }).version);
    assert.notEqual(a.version, build({ REDDIT_CONTENT_DISPLAY_MODE: "preview", MOCK_ANALYTICS_ENABLED: "true" }).version);
  });

  it("describes itself in one line that names only permitted providers", () => {
    const line = describeRedditContentPolicy(testRedditPolicy({ providers: ["arctic_shift"] }));
    assert.match(line, /display=preview/);
    assert.match(line, /arctic_shift\(display=preview,analytics=true,usernames=false\)/);
    assert.doesNotMatch(line, /mindcase/);
    assert.match(describeRedditContentPolicy(build({})), /providers=none-permitted/);
  });
});

describe("effective display mode", () => {
  const policy = build({
    REDDIT_CONTENT_DISPLAY_MODE: "preview",
    REDDIT_ANALYTICS_ENABLED: "true",
    ARCTIC_SHIFT_CONTENT_DISPLAY_MODE: "preview",
    ARCTIC_SHIFT_ANALYTICS_ENABLED: "true",
    PULLPUSH_CONTENT_DISPLAY_MODE: "metadata_only",
    MOCK_CONTENT_DISPLAY_MODE: "preview",
    MOCK_USERNAME_DISPLAY_ENABLED: "true",
  });

  it("is the most restrictive of the global mode and every provenance", () => {
    assert.equal(mostRestrictive("full", "preview", "metadata_only"), "metadata_only");
    assert.equal(mostRestrictive(), "disabled");
    assert.equal(displayModeFor("arctic_shift", policy), "preview");
    assert.equal(displayModeFor("pullpush", policy), "metadata_only");
    assert.equal(displayModeFor(["arctic_shift", "pullpush"], policy), "metadata_only", "a merge never upgrades");
    assert.equal(displayModeFor(["arctic_shift", "mindcase"], policy), "disabled");
  });

  it("treats missing or unknown provenance as DISABLED", () => {
    for (const p of [null, undefined, "", [], "someone_else", ["arctic_shift", "someone_else"]]) {
      assert.equal(displayModeFor(p as never, policy), "disabled", JSON.stringify(p));
    }
  });

  it("caps a provider at the global mode, and never reaches FULL without the flag", () => {
    const capped = build({ REDDIT_CONTENT_DISPLAY_MODE: "metadata_only", ARCTIC_SHIFT_CONTENT_DISPLAY_MODE: "preview" });
    assert.equal(displayModeFor("arctic_shift", capped), "metadata_only");
  });

  it("applies the global mode to every provider only with enforcement off (development)", () => {
    const loose = build({ REDDIT_CONTENT_DISPLAY_MODE: "preview", REDDIT_CONTENT_POLICY_ENFORCEMENT_ENABLED: "false" });
    assert.equal(displayModeFor("mindcase", loose), "preview");
  });

  it("lists the provenances that satisfy a mode, for SQL filters", () => {
    assert.deepEqual(provenancesPermitting("preview", policy).sort(), ["arctic_shift", "mock"]);
    assert.deepEqual(provenancesPermitting("metadata_only", policy).sort(), ["arctic_shift", "mock", "pullpush"]);
    assert.deepEqual(provenancesPermitting("preview", build({})), []);
    assert.deepEqual(provenancesWithAnalytics(policy), ["arctic_shift"]);
  });

  it("needs global AND provider permission for analytics and usernames", () => {
    assert.equal(analyticsAllowedFor("arctic_shift", policy), true);
    assert.equal(analyticsAllowedFor("mock", policy), false);
    assert.equal(analyticsAllowedFor(["arctic_shift", "mock"], policy), false);
    assert.equal(analyticsAllowedFor(null, policy), false, "unknown provenance fails closed");
    assert.equal(analyticsAllowedFor([], policy), false);
    assert.equal(analyticsAllowedFor("arctic_shift", build({ ARCTIC_SHIFT_ANALYTICS_ENABLED: "true" })), false);
    assert.equal(usernamesAllowedFor("mock", policy), true);
    assert.equal(usernamesAllowedFor("arctic_shift", policy), false);
    assert.equal(usernamesAllowedFor("mock", build({ MOCK_USERNAME_DISPLAY_ENABLED: "true" })), false, "not while content is disabled");
  });
});

describe("preview generation", () => {
  const long = "Bought more NVDA calls this morning because the earnings setup looks identical to last quarter and I refuse to learn anything from history at all";

  it("bounds a long body to the limit, ellipsis included, cut at a word", () => {
    const p = generatePreview(long, { maxLength: 100, short: "excerpt" });
    assert.ok(p.text);
    assert.equal(p.isTruncated, true);
    assert.ok(graphemes(p.text).length <= 100);
    assert.ok(p.text.endsWith("…"));
    const kept = p.text.slice(0, -1);
    assert.ok(long.startsWith(kept), "every character returned was stored: nothing invented");
    assert.equal(long[kept.length], " ", "cut at a word boundary");
  });

  it("never splits an emoji sequence or a combining mark", () => {
    const family = "👨‍👩‍👧‍👦";
    const p = generatePreview(family.repeat(150), { maxLength: 100, short: "excerpt" });
    assert.ok(p.text);
    const parts = graphemes(p.text);
    assert.ok(parts.length <= 100);
    for (const g of parts.slice(0, -1)) assert.equal(g, family);
    assert.equal(parts.at(-1), "…");

    const accented = "é".repeat(150);
    const q = generatePreview(accented, { maxLength: 40, short: "excerpt" });
    assert.ok(q.text);
    for (const g of graphemes(q.text).slice(0, -1)) assert.equal(g, "é");
  });

  it("shows at most half of a short body, and nothing when that half says nothing", () => {
    const body = "Diamond hands until the heat death of the universe"; // 50 chars
    const p = generatePreview(body, { maxLength: 100, short: "excerpt" });
    assert.ok(p.text);
    assert.ok(graphemes(p.text).length <= 25);
    assert.notEqual(p.text.replace("…", ""), body, "a preview never reproduces the whole comment");

    const tiny = generatePreview("to the moon 🚀", { maxLength: 100, short: "excerpt" });
    assert.equal(tiny.text, null);
    assert.equal(tiny.omitted, "short_content");
  });

  it("shows a short title whole, and bounds a long one", () => {
    assert.deepEqual(generatePreview("NVDA earnings thread", { maxLength: 100, short: "whole" }), {
      text: "NVDA earnings thread", isTruncated: false, omitted: null,
    });
    const t = generatePreview(long, { maxLength: 60, short: "whole" });
    assert.ok(t.text && graphemes(t.text).length <= 60 && t.isTruncated);
  });

  it("omits removed and empty content instead of showing a marker", () => {
    for (const marker of ["[deleted]", "[removed]", " [ Removed by Reddit ] "]) {
      assert.deepEqual(generatePreview(marker, { maxLength: 100, short: "excerpt" }), { text: null, isTruncated: false, omitted: "deleted" });
    }
    assert.equal(generatePreview(null, { maxLength: 100, short: "excerpt" }).omitted, "empty");
    assert.equal(generatePreview("   <br/>  ", { maxLength: 100, short: "excerpt" }).omitted, "empty");
  });

  it("returns plain text: no markup, no invisible or direction-overriding characters", () => {
    const text = normalizeForPreview(
      "<script>alert(1)</script> **Bold** [link text](https://evil.example) &amp; &lt;b&gt; ‮reversed​ ok\u0007 > quote",
    );
    assert.doesNotMatch(text, /[<>]script|\*\*|\]\(|evil\.example/);
    assert.doesNotMatch(text, /[‮​\u0007]/);
    assert.match(text, /Bold/);
    assert.match(text, /link text/);
    assert.match(text, /& /);
    assert.match(normalizeForPreview("👨‍👩‍👧"), /‍/, "ZWJ survives: it is part of the emoji");
  });
});

describe("links to the original", () => {
  const policy = testRedditPolicy();

  it("keeps only https Reddit links", () => {
    assert.equal(
      safeRedditLink("/r/wallstreetbets/comments/abc123/title/", policy),
      "https://www.reddit.com/r/wallstreetbets/comments/abc123/title/",
    );
    assert.equal(safeRedditLink("http://old.reddit.com/r/wsb/comments/x1/", policy), "https://www.reddit.com/r/wsb/comments/x1/");
    for (const bad of ["javascript:alert(1)", "data:text/html,hi", "https://reddit.com.evil.example/r/x", "https://evil.example/r/wsb", "", null, "not a url"]) {
      assert.equal(safeRedditLink(bad, policy), null, String(bad));
    }
  });

  it("strips credentials and never returns control characters", () => {
    const link = safeRedditLink("https://user:pass@www.reddit.com/r/wsb/comments/x1/", policy);
    assert.ok(link);
    assert.doesNotMatch(link, /user|pass|@/);
  });

  it("returns no link when external links are turned off", () => {
    const off = testRedditPolicy({ extra: { REDDIT_CONTENT_EXTERNAL_LINK: "false" } });
    assert.equal(safeRedditLink("/r/wallstreetbets/comments/abc123/title/", off), null);
  });
});

describe("item presentation", () => {
  const body = "This is a long enough comment body that it will definitely be excerpted rather than shown whole by the preview mode ending SENTINEL_TAIL";

  it("drops a disabled item entirely", () => {
    assert.equal(presentContent({ kind: "comment", provenance: "mindcase", body }, testRedditPolicy()), null);
    assert.equal(presentContent({ kind: "comment", provenance: "arctic_shift", body }, build({})), null);
  });

  it("returns no text at all in METADATA_ONLY", () => {
    const shown = presentContent({ kind: "post", provenance: "arctic_shift", title: "T", body }, testRedditPolicy({ mode: "metadata_only" }));
    assert.ok(shown);
    assert.equal(shown.title, null);
    assert.equal(shown.preview, null);
    assert.equal("body" in shown, false);
  });

  it("returns a bounded excerpt and no body in PREVIEW", () => {
    const shown = presentContent({ kind: "comment", provenance: "arctic_shift", body, authorHandle: "anon_abc123" }, testRedditPolicy());
    assert.ok(shown?.preview);
    assert.equal("body" in shown, false);
    assert.doesNotMatch(shown.preview, /SENTINEL_TAIL/);
    assert.ok(graphemes(shown.preview).length <= 100);
    assert.equal(shown.authorHandle, "anon_abc123");
  });

  it("returns complete text only in an authorized FULL mode", () => {
    const shown = presentContent({ kind: "comment", provenance: "arctic_shift", body }, testRedditPolicy({ mode: "full" }));
    assert.equal(shown?.body, body);
  });

  it("shows removed content as removed: no text, no author", () => {
    const shown = presentContent({ kind: "comment", provenance: "arctic_shift", body: "[removed]", authorHandle: "anon_abc123" }, testRedditPolicy());
    assert.deepEqual(shown && { preview: shown.preview, author: shown.authorHandle, omitted: shown.previewOmitted, deleted: shown.deleted }, {
      preview: null, author: null, omitted: "deleted", deleted: true,
    });
  });

  it("finds raw-content keys at any depth", () => {
    assert.deepEqual(findRawContentKeys({ a: [{ b: { selftext: "x" } }], body: "y", ok: { preview: "z" } }).sort(), ["$.a[0].b.selftext", "$.body"]);
    assert.deepEqual(findRawContentKeys({ preview: "x", items: [] }), []);
  });

  const item: SocialPostItem = {
    id: "t1_abc",
    provider: "arctic_shift",
    source: "reddit",
    subreddit: "wallstreetbets",
    type: "comment",
    title: undefined,
    text: body,
    url: "https://www.reddit.com/r/wallstreetbets/comments/p1/x/abc/",
    authorHash: "anon_abc123",
    createdAt: "2026-12-30T15:00:00.000Z",
    tickers: ["NVDA"],
    sentiment: "positive",
    stance: "bullish",
    confidence: 0.8,
    isScreenshot: false,
  } as SocialPostItem;

  it("builds the public social item field by field, with no raw text", () => {
    const shown = presentSocialItem({ ...item, rawProviderResponse: { body } } as never, testRedditPolicy());
    assert.ok(shown);
    assert.deepEqual(findRawContentKeys(shown), []);
    assert.equal("text" in shown, false);
    assert.doesNotMatch(JSON.stringify(shown), /SENTINEL_TAIL/);
    assert.deepEqual(shown.tickers, ["NVDA"]);
  });

  it("drops derived badges when analytics are not permitted", () => {
    const shown = presentSocialItem(item, testRedditPolicy({ analytics: false }));
    assert.deepEqual(shown && [shown.tickers, shown.sentiment, shown.stance, shown.confidence], [[], null, null, null]);
  });

  it("searches only the text the reader would see", () => {
    const post = { ...item, type: "post", title: "NVDA thread" } as SocialPostItem;
    const preview = searchableSocialItem(post, testRedditPolicy());
    assert.equal(preview.title, "NVDA thread");
    assert.equal(preview.text, undefined);
    const meta = searchableSocialItem(post, testRedditPolicy({ mode: "metadata_only" }));
    assert.equal(meta.title, undefined);
    assert.equal(searchableSocialItem(post, testRedditPolicy({ mode: "full" })).text, body);
  });
});

describe("analytics permission", () => {
  after(() => resetAnalyticsPermissionCache());

  it("is off without reading the corpus when analytics are globally off", async () => {
    resetAnalyticsPermissionCache();
    let reads = 0;
    const result = await redditAnalyticsPermission(async () => { reads += 1; return []; }, build({}));
    assert.equal(result.allowed, false);
    assert.equal(reads, 0);
  });

  it("a few stored records from a provider without permission EXCLUDE those records, they do not withhold every statistic", async () => {
    const policy = testRedditPolicy({ providers: ["arctic_shift"] });
    resetAnalyticsPermissionCache();
    const mixed = await redditAnalyticsPermission(async () => ["arctic_shift", "mindcase"], policy);
    assert.equal(mixed.allowed, true, "statistics are published from the permitted records");
    assert.equal(mixed.complete, false, "but the corpus is not complete");
    assert.deepEqual(mixed.permitted, ["arctic_shift"]);
    assert.deepEqual(mixed.excluded, ["mindcase"]);
    assert.match(mixed.reason ?? "", /excluded.*mindcase/);
    resetAnalyticsPermissionCache();
    const unlabeled = await redditAnalyticsPermission(async () => ["arctic_shift", null], policy);
    assert.equal(unlabeled.allowed, true);
    assert.deepEqual(unlabeled.excluded, ["<none>"], "a missing provenance is never permitted");
    resetAnalyticsPermissionCache();
    const clean = await redditAnalyticsPermission(async () => ["arctic_shift"], policy);
    assert.equal(clean.allowed, true);
    assert.equal(clean.complete, true);
    assert.deepEqual(clean.excluded, []);
  });

  it("is off when no provider is permitted analytics, even with analytics globally on", async () => {
    resetAnalyticsPermissionCache();
    let reads = 0;
    const policy = build({ REDDIT_ANALYTICS_ENABLED: "true", REDDIT_CONTENT_DISPLAY_MODE: "preview" });
    const result = await redditAnalyticsPermission(async () => { reads += 1; return ["arctic_shift"]; }, policy);
    assert.equal(result.allowed, false);
    assert.equal(reads, 0, "nothing to count from, so the corpus is not read");
  });

  it("caches per policy version, and fails closed without caching when the check fails", async () => {
    const policy = testRedditPolicy();
    resetAnalyticsPermissionCache();
    let reads = 0;
    const reader = async () => { reads += 1; return ["arctic_shift"]; };
    let t = 1_000_000;
    await redditAnalyticsPermission(reader, policy, () => t);
    await redditAnalyticsPermission(reader, policy, () => t);
    assert.equal(reads, 1);
    t += 61_000;
    await redditAnalyticsPermission(reader, policy, () => t);
    assert.equal(reads, 2, "expires after a minute");
    await redditAnalyticsPermission(reader, testRedditPolicy({ extra: { REDDIT_CONTENT_PREVIEW_MAX_LENGTH: "80" } }), () => t);
    assert.equal(reads, 3, "a new policy version checks again");

    resetAnalyticsPermissionCache();
    const failing = await redditAnalyticsPermission(async () => { throw new Error("db down"); }, policy);
    assert.equal(failing.allowed, false);
    assert.equal(failing.complete, false);
    assert.equal((await redditAnalyticsPermission(async () => ["arctic_shift"], policy)).allowed, true, "the failure was not cached");
  });
});

describe("per-record analytics eligibility", () => {
  const policy = testRedditPolicy({ providers: ["arctic_shift"] });

  it("splits records by provenance and reports what it excluded", () => {
    const items = [
      { id: 1, provider: "arctic_shift" },
      { id: 2, provider: "mindcase" },
      { id: 3, provider: null },
      { id: 4, provider: "arctic_shift" },
      { id: 5, provider: "made_up" },
    ];
    const { eligible, excluded } = partitionByAnalytics(items, (i) => i.provider, policy);
    assert.deepEqual(eligible.map((i) => i.id), [1, 4]);
    assert.equal(excluded.items, 3);
    assert.deepEqual(excluded.provenances, ["<none>", "made_up", "mindcase"]);
  });

  it("a merged record is eligible only if EVERY provenance is: never the most permissive", () => {
    const { eligible } = partitionByAnalytics(
      [{ sources: ["arctic_shift", "mindcase"] }, { sources: ["arctic_shift"] }],
      (i) => i.sources,
      policy,
    );
    assert.equal(eligible.length, 1);
  });

  it("publishes a worker snapshot only if every provenance on its stamp is permitted", () => {
    assert.equal(stampPermitsAnalytics("arctic_shift", policy), true);
    assert.equal(stampPermitsAnalytics("arctic_shift+mindcase", policy), false);
    assert.equal(stampPermitsAnalytics("arctic_shift,mindcase", policy), false, "comma-joined stamps too");
    assert.equal(stampPermitsAnalytics(null, policy), false);
    assert.equal(stampPermitsAnalytics("", policy), false);
    assert.equal(stampPermitsAnalytics("arctic_shift", build({})), false, "nothing is permitted by default");
  });

  it("stamps the counted provenances sorted, de-duplicated and joined", () => {
    assert.equal(provenanceStamp(["pullpush", "arctic_shift", "pullpush", null, ""]), "arctic_shift+pullpush");
    assert.equal(provenanceStamp([]), null);
  });
});

describe("route guards", () => {
  let server: Server;
  let base: string;
  let restore: () => void = () => {};

  const start = async () => {
    const app = express();
    app.get("/content", requireRedditContent, (_req, res) => { res.json({ ok: true }); });
    app.get("/analytics", requireRedditAnalytics, (_req, res) => { res.json({ ok: true }); });
    app.get("/legacy", requireCompleteRedditAnalytics, (_req, res) => { res.json({ ok: true }); });
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  after(async () => {
    restore();
    setRedditContentPolicyForTests(undefined);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("answers 451 with a machine-readable reason and no-store when disabled", async () => {
    await start();
    setRedditContentPolicyForTests(build({}));
    resetAnalyticsPermissionCache();
    for (const [path, reason] of [["/content", "reddit_content_disabled"], ["/analytics", "reddit_analytics_disabled"]] as const) {
      const res = await fetch(base + path);
      assert.equal(res.status, 451, path);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = (await res.json()) as { reason: string };
      assert.equal(body.reason, reason);
    }
  });

  it("passes, stamped with the policy version, when permitted", async () => {
    restore = useTestRedditPolicy();
    for (const path of ["/content", "/analytics", "/legacy"]) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("x-reddit-content-policy") ?? "", /^[0-9a-f]{12}$/);
    }
  });

  it("with records excluded from the corpus: per-record surfaces pass, surfaces with no per-record provenance answer 451", async () => {
    restore();
    restore = useTestRedditPolicy({ providers: ["arctic_shift"], corpus: ["arctic_shift", "mindcase"] });
    const perRecord = await fetch(base + "/analytics");
    assert.equal(perRecord.status, 200);
    const legacy = await fetch(base + "/legacy");
    assert.equal(legacy.status, 451);
    assert.equal(legacy.headers.get("cache-control"), "no-store");
    const body = (await legacy.json()) as { reason: string; detail?: string };
    assert.equal(body.reason, "reddit_analytics_disabled");
    assert.match(body.detail ?? "", /mindcase/);
  });
});

describe("response cache and the policy version", () => {
  it("never answers a request under one policy from an entry built under another", async () => {
    let version = "aaa";
    const cache = new ResponseCache({ ns: { ttlMs: 60_000 } }, 10, Date.now, () => version);
    let loads = 0;
    const load = async () => { loads += 1; return loads; };
    assert.equal(await cache.get({ namespace: "ns", key: "k", load }), 1);
    assert.equal(await cache.get({ namespace: "ns", key: "k", load }), 1);
    version = "bbb";
    assert.equal(await cache.get({ namespace: "ns", key: "k", load }), 2);
    cache.invalidateAll();
    assert.equal(await cache.get({ namespace: "ns", key: "k", load }), 3);
  });
});
