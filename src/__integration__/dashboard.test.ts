import "./requireTestDatabase.js";
// Fixed external ids and "exactly 3 bets" assume empty tables: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import express from "express";
import { once } from "node:events";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { dashboardRouter } from "../routes/dashboard.routes.js";
import { yoloArenaRouter } from "../routes/yoloArena.routes.js";
import { refreshTickerStrip } from "../jobs/refreshTickerStrip.job.js";
import { refreshMarketPulse } from "../jobs/refreshMarketPulse.job.js";
import { runJobOnce } from "../lib/jobRunner.js";

after(disconnectPrisma);

test("dashboard reads persisted job outputs and keeps unresolved Banbets unscored", async (t) => {
  const app = express();
  app.use("/api", dashboardRouter, yoloArenaRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}`;
  // Response.json() is typed `unknown`; each caller states the envelope payload it asserts on.
  async function get<T>(path: string): Promise<T> {
    const res = await fetch(`${origin}/api/${path}`);
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { data: T }).data;
  }
  type Bet = {
    status: string;
    score: number | null;
    identity?: unknown;
    handle?: string;
    move?: number;
  };
  type Snapshot = {
    data: { symbol: string; mentionCount?: number }[];
    meta: { snapshotAt: string; refreshFailed?: boolean };
  };
  type Pulse = { snapshotAt?: string; status: string; score: unknown; refreshFailed?: boolean };
  await prisma.$executeRaw`INSERT INTO wsb_banbets
    (username_hash,display_username,ticker,operator,target_price,side,status,created_at,expires_at,confirmation,score_delta,entry_price)
    VALUES ('anon_unknown',null,'QFIX','>',120,'bull','awaiting_outcome',now()-interval '2 days',now()-interval '1 day','confirmed',null,100),
    ('known','ActualAuthor','QFIX','>',120,'bull','lost',now()-interval '3 days',now()-interval '2 days','confirmed',-10,100)`;
  await prisma.$executeRaw`INSERT INTO wsb_banbets
    (username_hash,display_username,ticker,operator,target_price,side,status,created_at,expires_at,confirmation,outcome_comment_id)
    VALUES ('official','BotNamed','QFIX','>',120,'bull','expired',now()-interval '4 days',now()-interval '3 days','confirmed','t1_verdict')`;
  const bets = await get<Bet[]>("arena/bets?feed=1&preview=1&type=banbet&ticker=QFIX");
  assert.equal(bets.length, 3);
  assert.equal(bets[2].status, "expired");
  assert.equal(bets[2].score, null);
  assert.equal(bets[0].status, "unresolved");
  assert.equal(bets[0].score, null);
  assert.equal(bets[0].identity, undefined);
  assert.equal(bets[1].handle, "ActualAuthor");
  assert.equal(bets[1].move, 20);
  assert.equal(bets[1].status, "lost");
  assert.equal(
    (await get<Bet[]>("arena/bets?feed=1&preview=1&type=yolopulse&ticker=QFIX")).length,
    0,
  );
  await prisma.$executeRaw`INSERT INTO social_posts
    (external_id,provider,subreddit,title,tickers,stance,score,posted_at)
    SELECT 'dashboard-'||n, CASE WHEN n=0 THEN 'mock' ELSE 'arctic_shift' END,
    'wallstreetbets','Excerpt '||n,ARRAY['AAPL'],'bullish',100-n,now()-interval '1 minute'
    FROM generate_series(0,50)n`;
  assert(await runJobOnce("refreshTickerStrip", refreshTickerStrip));
  assert(await runJobOnce("refreshMarketPulse", refreshMarketPulse));
  const table = await get<Snapshot>("dashboard/trending-tickers");
  const strip = await get<Snapshot>("dashboard/ticker-strip");
  assert.equal(table.data[0].symbol, "AAPL");
  assert.equal(table.data[0].mentionCount, 50);
  assert.equal(strip.data[0].symbol, table.data[0].symbol);
  assert.equal(strip.meta.snapshotAt, table.meta.snapshotAt);
  assert.equal(
    (await get<{ excerpt: string }[]>("dashboard/top-mentions/AAPL"))[0].excerpt,
    "Excerpt 1",
  );
  const pulse = await get<Pulse>("dashboard/market-pulse");
  assert(pulse.snapshotAt);
  assert.equal(pulse.status, "ok");
  assert.equal(typeof pulse.score, "number");
  const failRefresh = async () => {
    throw new Error("simulated outage in disposable test");
  };
  assert.equal(await runJobOnce("refreshTickerStrip", failRefresh), false);
  assert.equal(await runJobOnce("refreshMarketPulse", failRefresh), false);
  const cached = await get<Snapshot>("dashboard/trending-tickers");
  assert.equal(cached.meta.refreshFailed, true);
  assert.equal(cached.data[0].symbol, table.data[0].symbol);
  assert.equal((await get<Pulse>("dashboard/market-pulse")).refreshFailed, true);
});
