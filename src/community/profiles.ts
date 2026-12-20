import { competitiveScores, globalEnabled } from "../services/arena/globalRanking.js";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { day, rules, performance, level, type Stats } from "./rules.js";
import { YOLO_PERIODS, yoloPeriodBounds } from "../services/arena/yoloPeriods.js";

type RecordRow = {
  user_id: string;
  public_id: string;
  xp: number;
  stats: Partial<Stats>;
  dynamic: boolean;
  cosmetic: string | null;
  featured: string[];
  handle: string;
  created_at: Date;
  verified: boolean;
  blocked: boolean;
  suspended: boolean;
  muted: boolean;
};
function identity(p: RecordRow) {
  return {
    id: p.public_id,
    handle: p.handle,
    level: level(p.xp),
    state: p.dynamic ? performance(p.stats).state : "NEUTRAL",
    cosmetic: p.cosmetic,
  };
}
export async function identities(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, ReturnType<typeof identity>>();
  const profiles = await prisma.$queryRaw<
    RecordRow[]
  >`select p.*,coalesce(nullif(u.display_name,''),'Trader '||left(p.public_id::text,6)) handle from community_profiles p join app_users u on u.id=p.user_id where p.user_id in (${Prisma.join(unique.map((id) => Prisma.sql`${id}::uuid`))}) and not blocked`;
  return new Map(profiles.map((p) => [p.user_id, identity(p)]));
}
export async function attach<T extends { owner: string | null; handle: string }>(rows: T[]) {
  const map = await identities(rows.flatMap((r) => (r.owner ? [r.owner] : [])));
  return rows.map(({ owner, ...r }) => {
    const profile = owner ? map.get(owner) : undefined;
    return { ...r, handle: owner ? (profile?.handle ?? "Trader") : r.handle, identity: profile };
  });
}
export async function record(id: string, self = true) {
  const [p] = await prisma.$queryRaw<
    RecordRow[]
  >`select p.*,coalesce(nullif(u.display_name,''),'Trader '||left(p.public_id::text,6)) handle,
 u.created_at,u.email_verified_at is not null as verified,
 exists(select from lounge_actions where target=u.id and action in ('ban','suspend') and (until_at is null or until_at>now())) suspended,
 exists(select from lounge_actions where target=u.id and action='silence' and until_at>now()) muted
 from community_profiles p join app_users u on u.id=p.user_id where ${self ? Prisma.sql`p.user_id` : Prisma.sql`p.public_id`}=${id}::uuid`;
  return p;
}
export function eligibility(p: RecordRow) {
  const cfg = rules.lounge,
    count = p.stats.count ?? 0;
  const checks: Record<string, boolean> = {
    ["Level " + cfg.level]: level(p.xp).number >= cfg.level,
    [cfg.decisions + " eligible decisions"]: count >= cfg.decisions,
    [Math.round(cfg.rate * 100) + "% eligible win rate"]:
      count > 0 && (p.stats.wins ?? 0) / count >= cfg.rate,
    "Positive recent YOLO Points": performance(p.stats).points > 0,
    ["Member for " + cfg.age + " days"]: Date.now() - +p.created_at >= cfg.age * day,
    "Verified account": p.verified,
    "No room suspension": !p.suspended,
    "Community standing": !p.blocked,
  };
  return {
    checks,
    qualified: Object.values(checks).every(Boolean),
    required: rules.levels[cfg.level - 1][0],
    muted: p.muted,
    moderator: (process.env.ELITE_MODERATORS ?? "").split(",").includes(p.user_id),
  };
}
export async function profile(id: string, self = false) {
  const p = await record(id, self);
  if (!p || (!self && p.blocked)) return null;
  const now = new Date();
  const windows = YOLO_PERIODS.map((period) => yoloPeriodBounds(period, now));
  const [sums] = await prisma.$queryRaw<
    { points: number[] }[]
  >`select array[${Prisma.join(windows.map(({ start, end }) => Prisma.sql`coalesce(sum(score_delta) filter (where resolved_at>=${start ?? new Date(0)} and resolved_at<${end}),0)::float`))}] as points from yolo_bets where user_id=${p.user_id}::uuid and status in ('won','lost')`;
  const periods = windows.map(({ label }, index) => ({ label, points: sums.points[index] }));
  const { wins = 0, count = 0, streak = 0, best = 0, weekly = 0, monthly = 0 } = p.stats;
  const [scores] = await prisma.$queryRaw<{banbetPoints:number|null; nativePoints:number|null; globalPoints:number}[]>(
    competitiveScores("alltime", now, p.user_id)
  );
  const links = await prisma.redditAccounts.findMany({
    where: {userId:p.user_id, verificationStatus:"verified", verifiedAt:{not:null}},
    select: {redditUsername:true},
  });
  const result = {
    ...identity(p),
    competitive: {
      reddit: links.map(l => l.redditUsername),
      banbet: scores?.banbetPoints ?? null,
      native: scores?.nativePoints ?? null,
      global: globalEnabled() ? scores?.globalPoints ?? null : null,
    },
    periods,
    wins,
    count,
    streak,
    best,
    weekly,
    monthly,
    featured: p.featured,
  };
  if (!self) return result;
  const badges = await prisma.$queryRaw<
    { badge: string; unlocked_at: Date }[]
  >`select badge,unlocked_at from achievement_unlocks where user_id=${id}::uuid order by unlocked_at desc`;
  const cosmetics = Object.entries(rules.cosmetics)
    .filter(([, name]) => badges.some((b) => b.badge === name))
    .map(([key]) => key);
  const [history] = await prisma.$queryRaw<{ total: number; won: number; lost: number }[]>`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status='won')::int AS won,
      count(*) FILTER (WHERE status='lost')::int AS lost
    FROM yolo_bets WHERE user_id=${id}::uuid`;
  const prizes =
    await prisma.$queryRaw`select c.kind,c.ends_at,c.finalized,r.rank,case r.rank when 1 then c.first_prize when 2 then c.second_prize else c.third_prize end cents from championship_ranks r join championships c on c.id=r.championship_id where r.user_id=${id}::uuid and c.approved and c.funded and c.published and r.rank<=3 order by c.ends_at desc`;
  // Only the owner may preview an expression that they have opted out of showing.
  return {
    ...result,
    prizes,
    ...history,
    badges,
    cosmetics,
    dynamic: p.dynamic,
    previewState: performance(p.stats).state,
    access: eligibility(p),
  };
}
