import type { Prisma } from "@prisma/client";
import { prisma, disconnectPrisma } from "../lib/prisma.js";
import { isMainModule } from "../lib/jobRunner.js";
import { evaluate, level, rules, type Bet, type Finish } from "./rules.js";

// Only the raw-query surface: satisfied by the base client's and by the shared
// (lease-fenced, see lib/prisma.ts) client's transaction alike.
type Tx = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;
export async function reconcile(tx: Tx, id: string, mode: "normal" | "dry" | "apply") {
  const [p] = await tx.$queryRaw<
    { blocked: boolean; enrolled: Date; xp: number }[]
  >`select blocked,enrolled,xp from community_profiles where user_id=${id}::uuid for update`;
  if (p.blocked) return null;
  const since = mode === "normal" ? p.enrolled : new Date(0);
  const bets = await tx.$queryRaw<
    Bet[]
  >`select id,ticker,entry_timestamp as "at",market_data_timestamp as quote,expires_at as expires,
 resolved_at as resolved,updated_at as confirmed,entry_price::float as entry,target_price::float as target,result_price::float as result,
 scoring_version as version,score_delta::float as points,status,direction,difficulty::float,
 (select count(distinct x.user_id) from yolo_bets x where x.ticker=b.ticker and x.target_price=b.target_price
 and x.created_at between b.created_at-interval '60 seconds' and b.created_at+interval '60 seconds') >= ${rules.cohort} as coordinated
 from yolo_bets b where user_id=${id}::uuid and
 ((resolved_at>=${since} and resolved_at<=now()) or (status='active' and expires_at>=${since}))
 order by entry_timestamp,id`;
  const finishes = await tx.$queryRaw<
    Finish[]
  >`select c.id,c.kind,r.rank,coalesce(c.approved_at,c.ends_at) as "at"
 from championship_ranks r join championships c on c.id=r.championship_id
 where r.user_id=${id}::uuid and c.finalized and c.approved and c.published and c.funded and c.ends_at<=now()
 and coalesce(c.approved_at,c.ends_at)>=${since} and r.rank between 1 and 10 order by 4,c.id`;
  const { stats, awards, badges } = evaluate(bets, finishes);
  const previous = await tx.$queryRaw<
    {
      source: string;
      total: number;
      revision: number;
      kind: string;
      bet: string | null;
      tournament: string | null;
    }[]
  >`select source,sum(amount)::int as total,max(revision) as revision,(array_agg(kind order by revision desc))[1] as kind,bet_id as bet,championship_id as tournament from experience_events where user_id=${id}::uuid and source not like 'admin/%' group by source,bet_id,championship_id`;
  const desired = new Map(awards.map((a) => [a.source, a]));
  const old = new Map(previous.map((a) => [a.source, a]));
  let xp = p.xp,
    changes = 0;
  for (const source of new Set([...old.keys(), ...desired.keys()])) {
    const last = old.get(source),
      reward = desired.get(source);
    // Do not reprice past awards when configuration changes.
    if (last?.total && reward && last.kind === reward.kind) continue;
    const amount = (reward?.amount ?? 0) - (last?.total ?? 0);
    if (!amount) continue;
    xp += amount;
    changes++;
    if (mode === "dry") continue;
    const kind = reward?.kind ?? "Correction";
    await tx.$executeRaw`insert into experience_events(user_id,source,revision,amount,kind,reason,bet_id,championship_id,version)
 values(${id}::uuid,${source},${(last?.revision ?? 0) + 1},${amount},${kind},${reward ? kind : "Source no longer eligible"},${reward?.bet ?? last?.bet ?? null}::uuid,${reward?.tournament ?? last?.tournament ?? null}::uuid,${rules.version})`;
  }
  const tier = level(xp);
  if (mode !== "dry") {
    for (const n of rules.milestones) if (tier.number >= n) badges.set(rules.levels[n - 1][1], "level/" + n);
    for (const [name, source] of badges)
      await tx.$executeRaw`insert into achievement_unlocks(user_id,badge,source,version) values(${id}::uuid,${name},${source},${rules.version}) on conflict do nothing`;
    await tx.$executeRaw`update community_profiles set stats=${JSON.stringify(stats)}::jsonb,dirty=false,enrolled=${since} where user_id=${id}::uuid`;
  }
  return {
    id,
    changes,
    delta: xp - p.xp,
    level: tier.number,
    eligible: stats.count,
    excluded: bets.filter((b) => b.status !== "active").length - stats.count,
    championships: finishes.length,
  };
}
export async function processCommunity(mode: "normal" | "dry" | "apply" = "normal") {
  const users = await prisma.$queryRaw<
    { id: string }[]
  >`select user_id as id from community_profiles where (dirty or ${mode !== "normal"}) and not blocked order by user_id limit ${mode === "normal" ? 100 : 2147483647}`;
  const report = [];
  for (const { id } of users) {
    try {
      const result = await prisma.$transaction((tx) => reconcile(tx, id, mode), { timeout: 30000 });
      if (result) report.push(result);
    } catch (e) {
      if (mode !== "normal") throw e;
      console.error("Community reconciliation deferred", id, e);
    }
  }
  return report;
}
if (isMainModule(import.meta.url)) {
  const mode = process.argv.includes("--apply") ? "apply" : "dry";
  try {
    const users = await processCommunity(mode);
    console.log(
      JSON.stringify(
        {
          mode,
          affected: users.filter((u) => u.changes).length,
          eligiblePredictions: users.reduce((n, u) => n + u.eligible, 0),
          excludedPredictions: users.reduce((n, u) => n + u.excluded, 0),
          estimatedDelta: users.reduce((n, u) => n + u.delta, 0),
          eligiblePlacements: users.reduce((n, u) => n + u.championships, 0),
          users,
        },
        null,
        2,
      ),
    );
  } finally {
    await disconnectPrisma();
  }
}
