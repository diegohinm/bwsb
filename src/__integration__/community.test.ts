import "./requireTestDatabase.js";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { randomUUID } from "node:crypto";
import { prisma, disconnectPrisma } from "../lib/prisma.js";
import { reconcile } from "../community/worker.js";

// The lounge test, whose fixtures are append-only, lives in
// communityLounge.test.ts and runs against a disposable database. This one
// rolls everything back, so it runs on the TEST project.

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
      // The same window processCommunity gives reconcile in production. Prisma's
      // 5 s default closed this transaction mid-test against the remote TEST
      // project (~20 round trips), and every later query then failed with
      // "Transaction not found" instead of reaching the rollback.
    }, { timeout: 30_000 }),
    (err) => err === rollback,
  );
});
