import "./requireTestDatabase.js";
// Fixed symbols and exact counts assume empty tables: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import express from "express";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { tickersRouter } from "../routes/tickers.routes.js";
import { useTestRedditPolicy } from "../services/social/__tests__/redditPolicyFixture.js";

/**
 * Regression for the latent 500s on GET /api/tickers/:t/overview and
 * GET /api/tickers/:t/mentions. Both serialized Prisma `BigInt` columns
 * (`market_snapshots.volume`, `ticker_mentions.id`) straight into
 * `res.json`, which throws "Do not know how to serialize a BigInt" as soon as
 * one row exists. Every assertion below runs against POPULATED tables.
 *
 * Both endpoints publish Reddit-derived data: they run under an explicit test
 * policy that permits arctic_shift (the production default shows none), and
 * every fixture post carries that provenance, as stored posts do.
 */

let restorePolicy: () => void = () => {};

const A = "ZTKA";
const B = "ZTKB";
const EMPTY = "ZTKE";
const HOUR = 3_600_000;

let origin = "";
let server: ReturnType<ReturnType<typeof express>["listen"]>;

type Row = Record<string, unknown>;
type DayBucket = { day: string; mentions: number; bullish: number; bearish: number; neutral: number; unique_authors: number };
type Overview = {
  data: {
    ticker: Row;
    market: Row | null;
    stance_split: { stance: string; n: number }[];
    mentions_over_time: DayBucket[];
    social_window: { timeframe: string };
    unavailable_sections: string[];
  };
};
type MentionsPage = { data: Row[]; meta: { limit: number; offset: number; has_more: boolean } };

async function get<T>(path: string): Promise<{ status: number; body: T }> {
  const res = await fetch(`${origin}/api/${path}`);
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

const ago = (ms: number) => new Date(Date.now() - ms);

before(async () => {
  restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"], corpus: ["arctic_shift"] });
  const app = express();
  app.use("/api", tickersRouter);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  origin = `http://127.0.0.1:${addr.port}`;

  await prisma.tickers.createMany({
    data: [
      { ticker: A, companyName: "Fixture A Corp", exchange: "NASDAQ" },
      { ticker: B, companyName: null, exchange: null },
      { ticker: EMPTY, companyName: "Fixture Empty Inc" },
    ],
  });

  // Six active-community posts (one missing every optional field) plus one in
  // an inactive community, which both endpoints must leave out.
  const posts = Array.from({ length: 6 }, (_, i) => ({
    redditPostId: `t3_ztk${i}`,
    subreddit: "wallstreetbets",
    title: `Fixture post ${i}`,
    authorHash: `author_${i % 3}`,
    score: 10 * i,
    numComments: i,
    permalink: i === 5 ? null : `/r/wallstreetbets/comments/ztk${i}/`,
    redditCreatedAt: i === 5 ? null : ago((i + 1) * HOUR),
    sources: ["arctic_shift"],
  }));
  await prisma.redditPosts.createMany({
    data: [
      ...posts,
      {
        redditPostId: "t3_ztkold",
        subreddit: "inactive_fixture_community",
        title: "Out of scope",
        authorHash: "author_x",
        sources: ["arctic_shift"],
      },
      // Stored from a provider nobody cleared for display: never listed.
      {
        redditPostId: "t3_ztkmc",
        subreddit: "wallstreetbets",
        title: "Not cleared",
        authorHash: "author_y",
        sources: ["arctic_shift", "mindcase"],
      },
    ],
  });

  // A is in every post; B in two of them (multiple tickers per post). All
  // mentions of a post share created_at, as one ingestion pass writes them.
  const sameInstant = ago(30 * 60_000);
  await prisma.tickerMentions.createMany({
    data: [
      ...posts.map((p, i) => ({
        ticker: A,
        redditPostId: p.redditPostId,
        createdAt: i < 3 ? sameInstant : ago((i + 2) * HOUR),
        narrativeType: i % 2 === 0 ? "squeeze" : null,
      })),
      { ticker: B, redditPostId: "t3_ztk0", createdAt: sameInstant },
      { ticker: B, redditPostId: "t3_ztk1", createdAt: sameInstant },
      { ticker: A, redditPostId: "t3_ztkold", createdAt: sameInstant },
      { ticker: A, redditPostId: "t3_ztkmc", createdAt: sameInstant },
    ],
  });

  // A volume beyond int4, and a snapshot whose optional columns are all null.
  await prisma.marketSnapshots.createMany({
    data: [
      { ticker: A, snapshotAt: ago(2 * HOUR), price: "101.25", volume: 9_876_543_210n, avgVolume: 5_000_000_000n, beta: "1.30", source: "fixture" },
      { ticker: A, snapshotAt: ago(26 * HOUR), price: "99.00", volume: 1n, source: "fixture" },
      { ticker: B, snapshotAt: ago(HOUR), source: "fixture" },
    ],
  });

  // Every stance class inside 24 h, one more bullish only inside 7 d.
  const stances = ["bullish", "bullish", "bullish", "bearish", "bearish", "neutral"];
  await prisma.tickerStanceEvents.createMany({
    data: [
      ...stances.map((stance, i) => ({ ticker: A, stance, subreddit: "wallstreetbets", createdAt: ago((i + 1) * HOUR) })),
      { ticker: A, stance: "bullish", subreddit: "wallstreetbets", createdAt: ago(3 * 24 * HOUR) },
      { ticker: A, stance: "bearish", subreddit: "inactive_fixture_community", createdAt: ago(HOUR) },
    ],
  });

  // Social items on two UTC days only, inside a 7 d window: the gap days must
  // not appear as fabricated zero buckets. Some items lack a stance.
  const day1 = ago(HOUR);
  const day3 = ago(3 * 24 * HOUR);
  await prisma.socialPosts.createMany({
    data: [
      { externalId: "ztk-p1", provider: "arctic_shift", subreddit: "wallstreetbets", tickers: [A], stance: "bullish", authorHash: "h1", postedAt: day1 },
      { externalId: "ztk-p2", provider: "arctic_shift", subreddit: "wallstreetbets", tickers: [A, B], stance: "bearish", authorHash: "h2", postedAt: day1 },
      { externalId: "ztk-p3", provider: "arctic_shift", subreddit: "wallstreetbets", tickers: [A], stance: null, authorHash: null, postedAt: day3 },
    ],
  });
  await prisma.socialComments.createMany({
    data: [
      { externalId: "ztk-c1", provider: "arctic_shift", subreddit: "wallstreetbets", postExternalId: "ztk-p1", tickers: [A], stance: "neutral", authorHash: "h3", postedAt: day1 },
      { externalId: "ztk-c2", provider: "arctic_shift", subreddit: "wallstreetbets", postExternalId: "ztk-p1", tickers: [A], stance: "bullish", authorHash: "h1", postedAt: day1 },
      { externalId: "ztk-c3", provider: "arctic_shift", subreddit: "wallstreetbets", postExternalId: "ztk-p3", tickers: [B], stance: "bearish", authorHash: "h4", postedAt: day3 },
    ],
  });
});

after(async () => {
  server?.close();
  restorePolicy();
  await disconnectPrisma();
});

describe("GET /api/tickers/:ticker/overview", () => {
  test("serves a populated ticker, with bigint columns as JSON numbers", async () => {
    const { status, body } = await get<Overview>(`tickers/${A}/overview?timeframe=24h`);
    assert.equal(status, 200, JSON.stringify(body));
    const o = body.data;
    assert(o.market);
    assert.equal(o.ticker.ticker, A);
    assert.deepEqual(o.unavailable_sections, []);
    // Latest snapshot, int8 volume beyond 2^31 kept exact.
    assert.equal(o.market.volume, 9_876_543_210);
    assert.equal(o.market.avg_volume, 5_000_000_000);
    assert.equal(o.market.price, 101.25);
    assert.equal(o.market.beta, 1.3);
    const split = Object.fromEntries(o.stance_split.map((s) => [s.stance, s.n]));
    assert.deepEqual(split, { bullish: 3, bearish: 2, neutral: 1 });
    assert.equal(o.social_window.timeframe, "24h");
  });

  test("a snapshot with every optional column null still serializes", async () => {
    const { status, body } = await get<Overview>(`tickers/${B}/overview`);
    assert.equal(status, 200, JSON.stringify(body));
    assert(body.data.market);
    assert.equal(body.data.market.volume, null);
    assert.equal(body.data.market.price, null);
    assert.equal(body.data.ticker.company_name, null);
  });

  test("incomplete coverage: only stored days appear, nothing is zero-filled", async () => {
    const { status, body } = await get<Overview>(`tickers/${A}/overview?timeframe=7d`);
    assert.equal(status, 200, JSON.stringify(body));
    const days = body.data.mentions_over_time;
    assert.equal(days.length, 2, JSON.stringify(days));
    const total = days.reduce((n, d) => n + d.mentions, 0);
    assert.equal(total, 5); // p1, p2, p3, c1, c2 mention A; c3 does not
    const recent = days.at(-1)!;
    assert.equal(recent.mentions, 4);
    assert.equal(recent.bullish, 2);
    assert.equal(recent.bearish, 1);
    assert.equal(recent.neutral, 1);
    assert.equal(recent.unique_authors, 3); // h1 twice
    assert.equal(days[0].mentions, 1); // stance and author both null
    const split = Object.fromEntries(body.data.stance_split.map((s) => [s.stance, s.n]));
    assert.equal(split.bullish, 4);
  });

  test("an empty ticker returns empty sections, not an error", async () => {
    const { status, body } = await get<Overview>(`tickers/${EMPTY}/overview`);
    assert.equal(status, 200, JSON.stringify(body));
    const o = body.data;
    assert.equal(o.market, null);
    assert.deepEqual(o.stance_split, []);
    assert.deepEqual(o.mentions_over_time, []);
    assert.deepEqual(o.unavailable_sections, []);
  });

  test("an unknown symbol is a 404", async () => {
    const { status } = await get<unknown>("tickers/ZZZQQ/overview");
    assert.equal(status, 404);
  });
});

describe("GET /api/tickers/:ticker/mentions", () => {
  test("serves populated mentions joined to their posts, bigint id as a number", async () => {
    const { status, body } = await get<MentionsPage>(`tickers/${A}/mentions`);
    assert.equal(status, 200, JSON.stringify(body));
    const rows = body.data;
    assert.equal(rows.length, 6); // the inactive-community and the uncleared post are excluded
    assert.ok(!rows.some((r) => r.reddit_post_id === "t3_ztkmc"), "a merge with an uncleared provider is never listed");
    for (const r of rows) {
      assert.equal(typeof r.id, "number");
      assert.equal(r.ticker, A);
      assert.equal(r.subreddit, "wallstreetbets");
    }
    const bare = rows.find((r) => r.reddit_post_id === "t3_ztk5")!;
    assert.equal(bare.permalink, null);
    assert.equal(bare.reddit_created_at, null);
    assert.deepEqual(body.meta, { limit: 100, offset: 0, has_more: false });
  });

  test("pages are stable and complete, even across equal created_at values", async () => {
    const seen: unknown[] = [];
    for (let offset = 0; ; offset += 2) {
      const { status, body } = await get<MentionsPage>(`tickers/${A}/mentions?limit=2&offset=${offset}`);
      assert.equal(status, 200, JSON.stringify(body));
      seen.push(...body.data.map((r) => r.id));
      assert.equal(body.meta.has_more, offset + 2 < 6);
      if (!body.meta.has_more) break;
    }
    assert.equal(seen.length, 6);
    assert.equal(new Set(seen).size, 6);
    const all = (await get<MentionsPage>(`tickers/${A}/mentions`)).body.data.map((r) => r.id);
    assert.deepEqual(seen, all);
  });

  test("a second ticker sees only its own mentions", async () => {
    const { body } = await get<MentionsPage>(`tickers/${B}/mentions`);
    assert.deepEqual(
      body.data.map((r) => String(r.reddit_post_id)).sort(),
      ["t3_ztk0", "t3_ztk1"],
    );
  });

  test("empty ticker and past-the-end offset return an empty page", async () => {
    assert.deepEqual((await get<MentionsPage>(`tickers/${EMPTY}/mentions`)).body, {
      data: [],
      meta: { limit: 100, offset: 0, has_more: false },
    });
    const past = await get<MentionsPage>(`tickers/${A}/mentions?offset=50`);
    assert.equal(past.status, 200);
    assert.deepEqual(past.body.data, []);
  });

  test("without analytics permission both endpoints withhold Reddit data", async () => {
    restorePolicy();
    restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"], analytics: false, corpus: ["arctic_shift"] });
    try {
      const mentions = await get<{ reason: string }>(`tickers/${A}/mentions`);
      assert.equal(mentions.status, 451);
      assert.equal(mentions.body.reason, "reddit_analytics_disabled");
      const overview = await get<Overview & { data: { withheld_sections: { sections: string[] } } }>(`tickers/${A}/overview`);
      assert.equal(overview.status, 200, "market data is still served");
      assert.ok(overview.body.data.market);
      assert.deepEqual(overview.body.data.stance_split, []);
      assert.ok(overview.body.data.withheld_sections.sections.includes("stance_split"));
    } finally {
      restorePolicy();
      restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"], corpus: ["arctic_shift"] });
    }
  });

  test("malformed paging is a 400, not a different page", async () => {
    for (const qs of ["limit=0", "limit=101", "limit=abc", "limit=-1", "offset=-1", "offset=1.5", "limit=2&limit=3"]) {
      const { status } = await get<unknown>(`tickers/${A}/mentions?${qs}`);
      assert.equal(status, 400, qs);
    }
  });
});
