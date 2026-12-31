import "./requireTestDatabase.js";
// Deletes rows of other provenances and writes fixed ids: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { after, before, describe, test } from "node:test";

import { createApp } from "../app.js";
import { buildRedditContentPolicy, setRedditContentPolicyForTests } from "../config/redditContentPolicy.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { responseCache } from "../lib/responseCache.js";
import { memoryCache } from "../services/cache/memoryCache.js";
import { discussionSource } from "../realtime/discussionSource.js";
import { saveSocialItems } from "../repositories/socialSnapshots.repository.js";
import {
  findRawContentKeys,
  redditAnalyticsPermission,
  resetAnalyticsPermissionCache,
  setAnalyticsCorpusReaderForTests,
} from "../services/social/redditContentPresentation.service.js";
import type { SocialPostItem } from "../services/social/socialData.types.js";
import { REDACTION_MARKER, redactRedditContent, type DeletionRequest } from "../services/social/redditContentDeletion.service.js";
import { testRedditPolicy, useTestRedditPolicy } from "../services/social/__tests__/redditPolicyFixture.js";

/**
 * THE EXPOSURE CRAWLER. Every public GET route of the real application (the
 * same route table server.ts serves, enumerated from the router, not listed by
 * hand) is requested under each display mode with SENTINEL content stored, and
 * no response may carry what that mode hides:
 *
 *   - the tail of a long body (a preview is a prefix: the tail is never in it)
 *   - a short comment (too short to excerpt: never shown below FULL)
 *   - anything stored from a provider nobody permitted (mindcase here)
 *   - a post merged from a permitted and an unpermitted provider
 *   - a Banbet author's real Reddit username (usernames are not permitted)
 *   - the author of removed content
 *   - in METADATA_ONLY and DISABLED, titles and excerpts too
 *   - any raw-content field (body, selftext, rawData, ...) at any depth
 *
 * Search parameters are crawled too, with hidden text as the query: a search
 * that matched hidden text would reveal it one query at a time. The SSE stream
 * is read live. A non-vacuity check proves the crawler reached the content:
 * in PREVIEW the permitted excerpt and title must appear somewhere.
 */

const TICKER = "ZQXT";
const S = {
  title: "ZQXTITLE",
  postHead: "ZQXHEAD",
  postTail: "ZQXBODYTAIL",
  commentHead: "ZQXCHEAD",
  commentTail: "ZQXCOMMENTTAIL",
  short: "ZQXSHORT",
  mindcase: "ZQXMINDCASE",
  realName: "ZQXREALNAME",
  mindcaseName: "ZQXMCNAME",
  merged: "ZQXMERGED",
  rpTitle: "ZQXRPTITLE",
  rpBody: "ZQXRPBODY",
  deletedAuthor: "anon_dead00",
  liveHead: "ZQXLIVEHEAD",
  liveTail: "ZQXLIVETAIL",
} as const;

const ALWAYS_HIDDEN = [S.postTail, S.commentTail, S.short, S.mindcase, S.realName, S.mindcaseName, S.merged, S.rpBody, S.deletedAuthor, S.liveTail];
const TEXT = [S.title, S.postHead, S.commentHead, S.rpTitle, S.liveHead];

const FILLER = "the setup looks the same as last quarter and the options chain is loaded with weeklies again so here we go";
const PSEUDONYM = "anon_bbbbbb";
/** Route prefixes whose `body` fields are native YOLOPulse content, not Reddit's. */
const NATIVE_CONTENT = ["/api/community"];

let server: Server;
let origin = "";

function permalink(id: string) {
  return `https://www.reddit.com/r/wallstreetbets/comments/${id}/zqx_thread/`;
}

function item(fields: Partial<SocialPostItem> & Pick<SocialPostItem, "id" | "provider" | "type">): SocialPostItem {
  return {
    source: fields.provider,
    subreddit: "wallstreetbets",
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    tickers: [TICKER],
    sentiment: "bullish",
    stance: "bullish",
    confidence: 0.9,
    isScreenshot: false,
    ...fields,
  } as SocialPostItem;
}

/** Every GET path of the app, from Express's own route table. */
function getRoutes(app: ReturnType<typeof createApp>): string[] {
  type Layer = {
    route?: { path: string | string[]; methods: Record<string, boolean> };
    name?: string;
    handle?: { stack?: Layer[] };
    regexp?: RegExp & { fast_slash?: boolean };
  };
  const mount = (layer: Layer) => {
    if (!layer.regexp || layer.regexp.fast_slash) return "";
    const m = layer.regexp.source.match(/^\^((?:\\\/[^\\?]+)*)\\\/\?\(\?=\\\/\|\$\)$/);
    return m ? m[1].replace(/\\\//g, "/") : null;
  };
  const out: string[] = [];
  const walk = (stack: Layer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route?.methods.get) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) if (typeof p === "string") out.push(prefix + p);
      } else if (layer.name === "router" && layer.handle?.stack) {
        const m = mount(layer);
        if (m !== null) walk(layer.handle.stack, prefix + m);
      }
    }
  };
  walk((app as unknown as { _router: { stack: Layer[] } })._router.stack, "");
  return [...new Set(out)];
}

function concrete(path: string): string {
  return path
    .replace(/:(ticker|symbol)\b(\([^)]*\))?\??/gi, TICKER)
    .replace(/:handle\b(\([^)]*\))?\??/g, PSEUDONYM)
    // A well-formed id that matches nothing: the crawl is about what a
    // response carries, not about id validation.
    .replace(/:[A-Za-z_]+(\([^)]*\))?\??/g, "00000000-0000-4000-8000-000000000001");
}

const SEARCHES = [
  "/api/discussion?q=ZQX",
  `/api/discussion?q=${S.postTail}`,
  `/api/discussion?q=${S.commentTail}`,
  `/api/discussion?q=${S.mindcase}`,
  `/api/discussion?search=${S.short}`,
  "/api/discussion?type=comments&limit=60",
  `/api/tickers/${TICKER}/discussion?search=${S.postTail}`,
  `/api/tickers/${TICKER}/discussion?timeframe=7d`,
  `/api/search?q=${S.rpBody}`,
  `/api/search?q=${S.merged}`,
  "/api/search?q=ZQX",
  `/api/arena/bets?feed=1&preview=1&type=banbet&ticker=${TICKER}`,
  `/api/arena/bets?type=banbet&ticker=${TICKER}`,
  "/api/arena/leaderboard?type=banbet",
  `/api/arena/leaderboard?type=banbet&q=${S.realName}`,
  `/api/arena/banbets/user/${S.realName}`,
  `/api/arena/banbets/user/${S.mindcaseName}`,
  "/api/tickers?sort=popular",
  `/api/dashboard/top-mentions/${TICKER}`,
  `/api/tickers/${TICKER}/social?limit=50`,
  "/api/pulse/subreddits?timeframe=24h",
];

/**
 * A search for hidden text must not return the item that holds it (by id, so
 * the check means something in every mode): a match would reveal the text one
 * query at a time.
 */
const ORACLES: [string, string[]][] = [
  [`/api/discussion?q=${S.postTail}`, ["zqxp1"]],
  [`/api/discussion?q=${S.commentTail}`, ["zqxc1"]],
  [`/api/discussion?q=${S.mindcase}`, ["zqxp2", "zqxc3"]],
  [`/api/discussion?search=${S.short}`, ["zqxc2"]],
  [`/api/tickers/${TICKER}/discussion?search=${S.postTail}`, ["zqxp1"]],
  [`/api/search?q=${S.rpBody}`, ["zqxrp1"]],
  [`/api/search?q=${S.merged}`, ["zqxrp2"]],
  [`/api/arena/banbets/user/${S.realName}`, [PSEUDONYM]],
  [`/api/arena/banbets/user/${S.mindcaseName}`, ["anon_ffffff"]],
];

type Crawl = { url: string; status: number; text: string; json: unknown }[];

async function crawl(paths: string[]): Promise<Crawl> {
  const out: Crawl = [];
  for (const url of paths) {
    const res = await fetch(origin + url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON: still scanned as text */
    }
    out.push({ url, status: res.status, text, json });
  }
  return out;
}

function resetCaches() {
  responseCache.invalidateAll();
  memoryCache.clear();
  resetAnalyticsPermissionCache();
}

let routes: string[] = [];

before(async () => {
  const app = createApp();
  routes = getRoutes(app)
    .filter((p) => !p.endsWith("/stream"))
    .map(concrete);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  origin = `http://127.0.0.1:${addr.port}`;

  // The stored-corpus check reads every row in this shared database: only
  // the provenance this file controls is left (rows other files wrote with
  // another or no provider would make the check depend on file order).
  await prisma.$executeRaw`DELETE FROM social_comments WHERE provider IS DISTINCT FROM 'arctic_shift'`;
  await prisma.$executeRaw`DELETE FROM social_posts WHERE provider IS DISTINCT FROM 'arctic_shift'`;
  await prisma.$executeRaw`DELETE FROM wsb_banbets WHERE provider IS DISTINCT FROM 'arctic_shift'`;

  await prisma.tickers.upsert({ where: { ticker: TICKER }, create: { ticker: TICKER, companyName: "Exposure Fixture" }, update: {} });

  const posts = [
    item({
      id: "zqxp1", redditId: "t3_zqxp1", provider: "arctic_shift", type: "post",
      title: `${S.title} earnings thread for ${TICKER}`,
      text: `${S.postHead} ${FILLER} ${FILLER} ${S.postTail}`,
      url: permalink("zqxp1"), authorHash: "anon_aaaaaaaaaaaa", score: 120, numComments: 3,
    }),
    item({
      id: "zqxp2", redditId: "t3_zqxp2", provider: "mindcase", type: "post",
      title: `${S.mindcase} title`, text: `${S.mindcase} ${FILLER}`, url: permalink("zqxp2"),
      authorHash: "anon_cccccccccccc", score: 999,
    }),
  ];
  const comments = [
    item({
      id: "zqxc1", redditId: "t1_zqxc1", provider: "arctic_shift", type: "comment", postExternalId: "zqxp1",
      text: `${S.commentHead} ${FILLER} ${S.commentTail}`, url: `${permalink("zqxp1")}zqxc1/`, authorHash: "anon_aaaaaaaaaaab",
    }),
    item({
      id: "zqxc2", redditId: "t1_zqxc2", provider: "arctic_shift", type: "comment", postExternalId: "zqxp1",
      text: `${S.short} ok`, authorHash: "anon_aaaaaaaaaaac",
    }),
    item({
      id: "zqxc3", redditId: "t1_zqxc3", provider: "mindcase", type: "comment", postExternalId: "zqxp1",
      text: `${S.mindcase} ${FILLER}`, authorHash: "anon_cccccccccccd",
    }),
    item({
      id: "zqxc4", redditId: "t1_zqxc4", provider: "arctic_shift", type: "comment", postExternalId: "zqxp1",
      text: "[deleted]", authorHash: "anon_dead00000000",
    }),
  ];
  await saveSocialItems([...posts, ...comments]);

  await prisma.redditPosts.createMany({
    data: [
      {
        redditPostId: "t3_zqxrp1", subreddit: "wallstreetbets", title: `${S.rpTitle} squeeze incoming`,
        bodyExcerpt: `${FILLER} ${FILLER} ${S.rpBody}`, authorHash: "anon_dddddddddddd", score: 50, numComments: 2,
        permalink: "/r/wallstreetbets/comments/zqxrp1/", redditCreatedAt: new Date(Date.now() - 3_600_000), sources: ["arctic_shift"],
      },
      {
        redditPostId: "t3_zqxrp2", subreddit: "wallstreetbets", title: `${S.merged} squeeze`,
        bodyExcerpt: `${S.merged} ${FILLER}`, authorHash: "anon_eeeeeeeeeeee", score: 70, numComments: 1,
        permalink: "/r/wallstreetbets/comments/zqxrp2/", redditCreatedAt: new Date(Date.now() - 3_600_000), sources: ["arctic_shift", "mindcase"],
      },
    ],
  });
  await prisma.tickerMentions.createMany({
    data: [
      { ticker: TICKER, redditPostId: "t3_zqxrp1", createdAt: new Date(Date.now() - 1_800_000) },
      { ticker: TICKER, redditPostId: "t3_zqxrp2", createdAt: new Date(Date.now() - 1_800_000) },
    ],
  });

  await prisma.$executeRaw`INSERT INTO wsb_banbets
    (username_hash, display_username, ticker, operator, target_price, side, status, created_at, expires_at, confirmation,
     score_delta, entry_price, provider, source, source_url)
    VALUES ('anon_bbbbbbbbbbbb', ${S.realName}, ${TICKER}, '>', 120, 'bull', 'lost', now() - interval '3 days', now() - interval '2 days',
            'confirmed', -10, 100, 'arctic_shift', 'banbet_bot', ${permalink("zqxbb1")}),
           ('anon_ffffffffffff', ${S.mindcaseName}, ${TICKER}, '>', 120, 'bull', 'won', now() - interval '3 days', now() - interval '2 days',
            'confirmed', 10, 100, 'mindcase', 'banbet_bot', ${permalink("zqxbb2")})`;
});

after(async () => {
  discussionSource.stop();
  setRedditContentPolicyForTests(undefined);
  setAnalyticsCorpusReaderForTests(undefined);
  server?.closeAllConnections?.();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await disconnectPrisma();
});

function assertNoExposure(results: Crawl, hidden: readonly string[], label: string) {
  const leaks: string[] = [];
  for (const r of results) {
    // A response may echo the caller's own query (meta.query): that is the
    // caller's text, not stored content. Whether the search MATCHED hidden
    // text is what assertNoOracle checks.
    for (const s of hidden) if (!r.url.includes(s) && r.text.includes(s)) leaks.push(`${label} ${r.url} → ${s}`);
    if (!NATIVE_CONTENT.some((p) => r.url.startsWith(p))) {
      for (const key of findRawContentKeys(r.json)) leaks.push(`${label} ${r.url} → raw field ${key}`);
    }
  }
  assert.deepEqual(leaks, [], leaks.join("\n"));
}

function assertNoOracle(results: Crawl, label: string) {
  const matches: string[] = [];
  for (const [url, ids] of ORACLES) {
    const r = results.find((x) => x.url === url);
    assert.ok(r, url);
    for (const id of ids) if (r.text.includes(id)) matches.push(`${label} ${url} matched ${id}`);
  }
  assert.deepEqual(matches, [], matches.join("\n"));
}

/** 503 "not configured" (OAuth, the worker secret) is a configuration answer; a 500 is a failure. */
function assertNoServerErrors(results: Crawl, label: string) {
  const errors = results.filter((r) => r.status >= 500 && !(r.status === 503 && /not configured/i.test(r.text))).map((r) => `${label} ${r.url} → ${r.status} ${r.text.slice(0, 160)}`);
  assert.deepEqual(errors, [], errors.join("\n"));
}

describe("Reddit content exposure across every public GET route", () => {
  test("the crawler sees the real route table", () => {
    assert.ok(routes.length > 60, `only ${routes.length} routes found — the enumeration broke`);
    for (const expected of ["/api/discussion", `/api/tickers/${TICKER}/mentions`, "/api/pulse/subreddits", "/api/arena/bets"]) {
      assert.ok(routes.includes(expected), expected);
    }
  });

  test("DISABLED (the production default): nothing of Reddit's leaves the API", async () => {
    setRedditContentPolicyForTests(buildRedditContentPolicy({}, { production: false }));
    setAnalyticsCorpusReaderForTests(async () => ["arctic_shift"]);
    resetCaches();
    const results = await crawl([...routes, ...SEARCHES]);
    assertNoServerErrors(results, "disabled");
    assertNoExposure(results, [...ALWAYS_HIDDEN, ...TEXT, PSEUDONYM], "disabled");
    assertNoOracle(results, "disabled");
    for (const url of ["/api/discussion", `/api/tickers/${TICKER}/discussion`, "/api/pulse/subreddits", `/api/tickers/${TICKER}/mentions`]) {
      const r = results.find((x) => x.url === url);
      assert.equal(r?.status, 451, url);
      assert.match(r?.text ?? "", /reddit_(content|analytics)_disabled/);
    }
  });

  test("METADATA_ONLY: identity and numbers, no titles, no excerpts", async () => {
    useTestRedditPolicy({ mode: "metadata_only", providers: ["arctic_shift"] });
    resetCaches();
    const results = await crawl([...routes, ...SEARCHES]);
    assertNoServerErrors(results, "metadata_only");
    assertNoExposure(results, [...ALWAYS_HIDDEN, ...TEXT], "metadata_only");
    assertNoOracle(results, "metadata_only");
    const feed = results.find((r) => r.url === "/api/discussion");
    assert.equal(feed?.status, 200);
    assert.match(feed?.text ?? "", /zqxp1/, "the item itself is listed — as metadata");
  });

  test("PREVIEW: bounded excerpts and titles, and nothing beyond them", async () => {
    useTestRedditPolicy({ mode: "preview", providers: ["arctic_shift"] });
    resetCaches();
    const results = await crawl([...routes, ...SEARCHES]);
    assertNoServerErrors(results, "preview");
    assertNoExposure(results, ALWAYS_HIDDEN, "preview");
    const all = results.map((r) => r.text).join("\n");
    for (const shown of [S.title, S.postHead, S.commentHead, S.rpTitle]) {
      assert.ok(all.includes(shown), `non-vacuity: ${shown} (permitted in PREVIEW) appears nowhere — the crawler did not reach the content`);
    }
    assertNoOracle(results, "preview");
    // The same searches DO find what is visible: the filter is not "match nothing".
    const visible = await crawl([`/api/discussion?q=${S.title}`, `/api/search?q=${S.rpTitle}`]);
    assert.ok(visible[0].text.includes("zqxp1"), "a search for a shown title finds the post");
    assert.ok(visible[1].text.includes("zqxrp1"), "a search for a shown title finds the post");
  });

  test("PREVIEW over SSE: a live item streams as an excerpt", { timeout: 30_000 }, async () => {
    useTestRedditPolicy({ mode: "preview", providers: ["arctic_shift"] });
    resetCaches();
    const controller = new AbortController();
    const res = await fetch(`${origin}/api/discussion/stream`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          received += decoder.decode(value, { stream: true });
        }
      } catch {
        /* aborted */
      }
    })();
    // The first poll primes (records what exists without emitting); rows
    // written after it are pushed.
    await new Promise((r) => setTimeout(r, discussionSource.intervalMs + 1_000));
    await saveSocialItems([
      item({
        id: "zqxlive1", redditId: "t1_zqxlive1", provider: "arctic_shift", type: "comment", postExternalId: "zqxp1",
        text: `${S.liveHead} ${FILLER} ${S.liveTail}`, authorHash: "anon_aaaaaaaaaaad",
        createdAt: new Date().toISOString(),
      }),
      item({
        id: "zqxlive2", redditId: "t1_zqxlive2", provider: "mindcase", type: "comment", postExternalId: "zqxp1",
        text: `${S.mindcase} live ${FILLER}`, authorHash: "anon_aaaaaaaaaaae", createdAt: new Date().toISOString(),
      }),
    ]);
    const deadline = Date.now() + discussionSource.intervalMs * 3 + 2_000;
    while (!received.includes(S.liveHead) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    controller.abort();
    await pump;
    assert.match(received, /"kind":"hello"/);
    assert.ok(received.includes(S.liveHead), "the live comment was pushed (non-vacuity)");
    for (const s of [S.liveTail, S.mindcase]) assert.ok(!received.includes(s), `SSE leaked ${s}`);
    for (const frame of received.split("\n\n").filter((f) => f.startsWith("data: "))) {
      assert.deepEqual(findRawContentKeys(JSON.parse(frame.slice(6))), [], frame.slice(0, 200));
    }
  });

  test("DISABLED closes the live transports too", async () => {
    setRedditContentPolicyForTests(buildRedditContentPolicy({}, { production: false }));
    const res = await fetch(`${origin}/api/discussion/stream`);
    assert.equal(res.status, 451);
    await res.body?.cancel();
  });
});

describe("analytics permission against the stored corpus (SQL)", () => {
  test("is granted only while every stored provenance is permitted", async () => {
    setAnalyticsCorpusReaderForTests(undefined); // the real query
    const policy = testRedditPolicy({ providers: ["arctic_shift"] });
    setRedditContentPolicyForTests(policy);
    resetAnalyticsPermissionCache();
    const withMindcase = await redditAnalyticsPermission();
    assert.equal(withMindcase.allowed, false, "mindcase rows are stored and mindcase is not permitted");
    assert.match(withMindcase.reason ?? "", /mindcase/);
    assert.ok(withMindcase.provenances.includes("arctic_shift"));

    await prisma.$executeRaw`DELETE FROM social_comments WHERE provider = 'mindcase'`;
    await prisma.$executeRaw`DELETE FROM social_posts WHERE provider = 'mindcase'`;
    resetAnalyticsPermissionCache();
    const stillBanbet = await redditAnalyticsPermission();
    assert.equal(stillBanbet.allowed, false, "every Banbet counts, whatever its age");

    await prisma.$executeRaw`DELETE FROM wsb_banbets WHERE provider = 'mindcase'`;
    resetAnalyticsPermissionCache();
    const clean = await redditAnalyticsPermission();
    assert.deepEqual(clean, { allowed: true, reason: null, provenances: ["arctic_shift"] });

    await prisma.$executeRaw`UPDATE wsb_banbets SET provider = NULL WHERE username_hash = 'anon_bbbbbbbbbbbb'`;
    resetAnalyticsPermissionCache();
    const unlabeled = await redditAnalyticsPermission();
    assert.equal(unlabeled.allowed, false, "a row without provenance blocks statistics");
    assert.match(unlabeled.reason ?? "", /<none>/);
    await prisma.$executeRaw`UPDATE wsb_banbets SET provider = 'arctic_shift' WHERE username_hash = 'anon_bbbbbbbbbbbb'`;
  });
});

describe("deletion: redaction in place", () => {
  const c1 = () =>
    item({
      id: "zqxc1", redditId: "t1_zqxc1", provider: "arctic_shift", type: "comment", postExternalId: "zqxp1",
      text: `${S.commentHead} ${FILLER} ${S.commentTail}`, url: `${permalink("zqxp1")}zqxc1/`, authorHash: "anon_aaaaaaaaaaab",
    });
  const requests: DeletionRequest[] = [
    { kind: "comment", redditId: "t1_zqxc1", reason: "author_deleted" },
    { kind: "comment", redditId: "zqxlive1", reason: "account_deleted" },
    { kind: "post", redditId: "t3_zqxrp1", reason: "moderator_removed" },
  ];

  test("a dry run counts and writes nothing", async () => {
    const before = await prisma.socialComments.findFirstOrThrow({ where: { externalId: "zqxc1" }, select: { body: true } });
    const plan = await redactRedditContent(requests);
    assert.equal(plan.execute, false);
    assert.equal(plan.redacted, 0);
    assert.equal(plan.matched.socialComments, 2);
    assert.equal(plan.matched.redditPosts, 1);
    const afterDry = await prisma.socialComments.findFirstOrThrow({ where: { externalId: "zqxc1" }, select: { body: true } });
    assert.equal(afterDry.body, before.body);
  });

  test("executed, the text is gone from every public surface and stays gone on re-ingestion", async () => {
    useTestRedditPolicy({ mode: "preview", providers: ["arctic_shift"] });
    resetCaches();
    const shownBefore = (await crawl([...routes, ...SEARCHES])).map((r) => r.text).join("\n");
    assert.ok(shownBefore.includes(S.commentHead) && shownBefore.includes(S.rpTitle), "shown before the redaction");

    const plan = await redactRedditContent(requests, { execute: true });
    assert.ok(plan.redacted >= 3, JSON.stringify(plan));
    const rows = await prisma.socialComments.findMany({
      where: { externalId: { in: ["zqxc1", "zqxlive1"] } }, select: { externalId: true, body: true, authorHash: true }, orderBy: { externalId: "asc" },
    });
    assert.deepEqual(rows, [
      { externalId: "zqxc1", body: REDACTION_MARKER, authorHash: "anon_aaaaaaaaaaab" },
      { externalId: "zqxlive1", body: REDACTION_MARKER, authorHash: null },
    ], "an account deletion also clears the author reference");
    const rp = await prisma.redditPosts.findUniqueOrThrow({ where: { redditPostId: "t3_zqxrp1" }, select: { title: true, bodyExcerpt: true } });
    assert.deepEqual(rp, { title: REDACTION_MARKER, bodyExcerpt: null });
    assert.ok(await prisma.deletedOrChangedContentEvents.count({ where: { redditCommentId: "zqxc1" } }) >= 1, "the live stream is told");
    const version = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM cache_versions WHERE namespace = 'reddit.content'`;
    assert.equal(version[0]?.n, 1, "every API process drops its cached Reddit responses");

    resetCaches();
    const after = await crawl([...routes, ...SEARCHES]);
    assertNoServerErrors(after, "redacted");
    assertNoExposure(after, [...ALWAYS_HIDDEN, S.commentHead, S.rpTitle, S.liveHead], "redacted");

    // A provider that still holds a copy delivers it again: the tombstone wins.
    await saveSocialItems([c1()]);
    const again = await prisma.socialComments.findFirstOrThrow({ where: { externalId: "zqxc1" }, select: { body: true } });
    assert.equal(again.body, REDACTION_MARKER);
  });
});
