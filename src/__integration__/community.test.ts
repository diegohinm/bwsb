import "./requireTestDatabase.js";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { randomUUID } from "node:crypto";
import express from "express";
import cookieParser from "cookie-parser";
import { createSession, clearSession } from "../services/auth/session.service.js";
import { optionalAuth } from "../middleware/optionalAuth.js";
import { prisma, disconnectPrisma } from "../lib/prisma.js";
import { community } from "../community/routes.js";
import { reconcile } from "../community/worker.js";
import { rules } from "../community/rules.js";
import { profile } from "../community/profiles.js";
import { championships } from "../routes/championships.js";
import { yoloArenaRouter } from "../routes/yoloArena.routes.js";

after(async () => {
  await disconnectPrisma();
});

test("dry run, replay and correction are auditable and transactional", async () => {
  const user = randomUUID(),
    bet = randomUUID();
  const rollback = new Error("rollback fixture");
  await assert.rejects(
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`insert into app_users(id,email,email_normalized) values(${user}::uuid,${user},${user})`;
      await tx.$executeRaw`insert into yolo_bets(id,user_id,ticker,entry_timestamp,market_data_timestamp,entry_price,target_price,direction,status,expires_at,resolved_at,result_price,score_delta,scoring_version,difficulty)
 values(${bet}::uuid,${user}::uuid,'FIX',now()-interval '2 hours',now()-interval '2 hours',100,110,'up','won',now(),now()-interval '1 hour',111,100,'v1',2)`;
      assert.equal((await reconcile(tx, user, "normal"))?.delta, 0);
      assert.equal((await reconcile(tx, user, "dry"))?.delta, 150);
      assert.equal((await reconcile(tx, user, "apply"))?.delta, 150);
      assert.equal((await reconcile(tx, user, "apply"))?.delta, 0);
      await tx.$executeRaw`update yolo_bets set status='cancelled' where id=${bet}::uuid`;
      assert.equal((await reconcile(tx, user, "normal"))?.delta, -150);
      const [row] = await tx.$queryRaw<
        { xp: number; total: number; n: number }[]
      >`select xp,sum(amount)::int as total,count(*)::int as n from community_profiles join experience_events using(user_id) where user_id=${user}::uuid group by xp`;
      assert.deepEqual(row, { xp: 0, total: 0, n: 4 });
      throw rollback;
    }),
    (err) => err === rollback,
  );
});

test("lounge checks every request, protects profile data and audits moderation", async (t) => {
  // Fixtures with append-only records are confined to disposable local databases.
  if (
    new URL(process.env.DATABASE_URL!).hostname !== "127.0.0.1" ||
    process.env.COMMUNITY_DISPOSABLE !== "true"
  )
    return t.skip("requires disposable PostgreSQL");
  const user = randomUUID(),
    mod = randomUUID();
  const app = express();
  app.use(express.json(), cookieParser());
  app.use(optionalAuth);
  const sessions = new Map<string, string>();
  app.use("/tournaments", championships);
  app.use(yoloArenaRouter);
  app.use(community);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const call = (path: string, id = "", body?: unknown) =>
    fetch("http://127.0.0.1:" + addr.port + path, {
      method: body ? "POST" : "GET",
      headers: { cookie: "yt_session=" + (sessions.get(id) ?? ""), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  // Response.json() is typed `unknown`; each caller states the envelope payload it asserts on.
  const data = async <T>(response: Promise<Response>) =>
    ((await (await response).json()) as { data: T }).data;
  type Identity = { identity: { id: string } };
  type PublicProfile = {
    level: { number: number };
    state?: string;
    cosmetic?: string;
    previewState?: string;
    access?: unknown;
    prizes?: unknown;
  };
  type Message = { id: string; reply?: string };
  try {
    for (const id of [user, mod])
      await prisma.$executeRaw`insert into app_users(id,email,email_normalized,email_verified_at,created_at,last_login_at) values(${id}::uuid,${id},${id},now(),now()-interval '40 days',now())`;
    for (const id of [user, mod]) sessions.set(id, await createSession(id));
    const p = await profile(user, true);
    assert.ok(p);
    const initialProfile = await data<PublicProfile>(call("/profiles/" + p.id));
    assert.equal(initialProfile.level.number, 1);
    assert.ok(!JSON.stringify(initialProfile).includes(user));
    assert.equal(
      (await call("/preferences", user, { cosmetic: "monthly", dynamic: true, featured: [] })).status,
      400,
    );
    const [event] = await prisma.$queryRaw<
      { id: string }[]
    >`insert into championships(kind,starts_at,ends_at,cutoff,min_seconds,max_seconds,minimum_age,countries,tickers,rules,pool,approved,funded,published) values('weekly',now()-interval '6 hours',now()-interval '1 hour',now()-interval '1 hour',60,7200,18,ARRAY['CO'],ARRAY['FIX'],'testing',10000,true,true,true) returning id`;
    await prisma.$executeRaw`insert into championship_entries(championship_id,user_id,country,accepted_at) values(${event.id}::uuid,${user}::uuid,'CO',now()-interval '5 hours')`;
    await prisma.$executeRaw`insert into yolo_bets(user_id,ticker,created_at,entry_timestamp,market_data_timestamp,entry_price,target_price,direction,status,expires_at,resolved_at,result_price,score_delta,scoring_version,difficulty)
 values(${user}::uuid,'FIX',now()-interval '4 hours',now()-interval '4 hours',now()-interval '4 hours',100,110,'up','won',now()-interval '3 hours',now()-interval '3 hours',111,100,'v1',2)`;
    const [standing] = await data<Identity[]>(call("/tournaments/" + event.id + "/standings"));
    assert.equal(standing.identity.id, p.id);
    const [feed] = await data<(Identity & { owner?: unknown })[]>(
      call("/arena/bets?feed=1&type=yolopulse"),
    );
    assert.equal(feed.identity.id, p.id);
    assert.equal(feed.owner, undefined);
    await prisma.$executeRaw`update championships set finalized=true where id=${event.id}::uuid`;
    assert.equal((await prisma.$transaction((tx) => reconcile(tx, user, "normal")))?.delta, 1000);
    assert.equal((await prisma.$transaction((tx) => reconcile(tx, user, "normal")))?.delta, 0);
    assert.equal((await profile(user, true))?.state, "CHAMPION");
    assert.equal(
      (
        await call("/preferences", user, {
          cosmetic: "weekly",
          dynamic: false,
          featured: ["Weekly Champion"],
        })
      ).status,
      200,
    );
    assert.equal((await profile(user, true))?.state, "NEUTRAL");
    const privateProfile = await data<{ previewState?: string }>(call("/me", user));
    assert.equal(privateProfile.previewState, "CHAMPION");
    const publicProfile = await data<PublicProfile>(call("/profiles/" + p.id));
    assert.equal(publicProfile.state, "NEUTRAL");
    assert.equal(publicProfile.cosmetic, "weekly");
    assert.equal(publicProfile.previewState, undefined);
    assert.equal(publicProfile.access, undefined);
    assert.equal(publicProfile.prizes, undefined);
    assert.equal((await call("/lounge/messages")).status, 401);
    assert.equal((await call("/lounge/events")).status, 401);
    process.env.ELITE_LOUNGE_ENABLED = "false";
    assert.equal((await call("/lounge/messages", user)).status, 403);
    process.env.ELITE_LOUNGE_ENABLED = "true";
    process.env.ELITE_REVIEWED = "true";
    process.env.ELITE_MODERATORS = mod;
    rules.lounge.minimumActive = 1;
    for (const id of [mod, user]) {
      if (id === user) {
        assert.equal((await call("/lounge/messages", id)).status, 403);
        assert.equal((await call("/lounge/events", id)).status, 403);
      }
      await prisma.$executeRaw`update community_profiles set xp=20000,stats=${JSON.stringify({ wins: 20, count: 30, recent: [{ time: Date.now(), points: 50, won: true }] })}::jsonb where user_id=${id}::uuid`;
    }
    const token = sessions.get(user)!;
    const stream = await fetch("http://127.0.0.1:" + addr.port + "/lounge/events", {
      headers: { cookie: "yt_session=" + token },
      signal: AbortSignal.timeout(16000),
    });
    const reader = stream.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /refresh/);
    assert.equal((await call("/lounge/messages", user, { body: "<script>" })).status, 400);
    assert.equal((await call("/lounge/messages", user, { body: "hello" })).status, 201);
    assert.equal((await call("/lounge/messages", user, { body: "hello" })).status, 429);
    assert.match(new TextDecoder().decode((await reader.read()).value), /refresh/);
    await clearSession(token);
    assert.match(new TextDecoder().decode((await reader.read()).value), /revoked/);
    assert.equal((await call("/lounge/messages", user)).status, 401);
    sessions.set(user, await createSession(user));
    const [message] = await data<Message[]>(call("/lounge/messages", mod));
    const action = { message: message.id, reason: "test" };
    assert.equal((await call("/lounge/reports", user)).status, 403);
    assert.equal((await call("/lounge/messages", mod, { body: "reply", reply: message.id })).status, 201);
    const history = await data<Message[]>(call("/lounge/messages", user));
    assert.equal(history[0].reply, message.id);
    const older = await data<Message[]>(call("/lounge/messages?before=" + history[0].id, user));
    assert.equal(older[0].id, message.id);
    assert.equal((await call("/lounge/actions", mod, { ...action, action: "silence" })).status, 200);
    assert.equal((await call("/lounge/messages", user, { body: "muted" })).status, 403);
    assert.equal((await call("/lounge/actions", user, { ...action, action: "ban" })).status, 403);
    assert.equal((await call("/lounge/actions", mod, { ...action, action: "report" })).status, 200);
    assert.equal((await call("/lounge/reports", mod)).status, 200);
    assert.equal((await call("/lounge/actions", mod, { ...action, action: "remove" })).status, 200);
    assert.equal((await call("/lounge/actions", mod, { ...action, action: "ban" })).status, 200);
    assert.equal((await call("/lounge/messages", user)).status, 403);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
