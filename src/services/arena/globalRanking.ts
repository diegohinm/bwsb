import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import { analyticsEligibleProvenances } from "../social/redditContentPresentation.service.js";
import { YOLO_SCORE_CONFIG } from "./yoloScore.config.js";
import { yoloPeriodBounds, type YoloPeriod } from "./yoloPeriods.js";

// Banbet v1 uses magnitude/speed, native v1 uses volatility. Require explicit
// approval of the two scales before publishing any combined totals.
export function globalEnabled() {
  return process.env.FEATURE_GLOBAL_RANKING_ENABLED === "true";
}

export function competitiveScores(period: YoloPeriod, now: Date, user?: string) {
  const { start, end } = yoloPeriodBounds(period, now);
  const window = Prisma.sql`b.status IN ('won','lost') AND b.score_delta IS NOT NULL
    AND b.resolved_at >= ${start ?? new Date(0)} AND b.resolved_at < ${now < end ? now : end}`;
  // IDs are disjoint by source until a verified association exists. No
  // championship joins, so enrollment and settlement cannot multiply rows.
  return Prisma.sql`
    WITH events AS (
      SELECT b.user_id owner, NULL::text reddit, NULL::numeric banbet, b.score_delta native
      FROM yolo_bets b WHERE ${window}
      ${user ? Prisma.sql`AND b.user_id=${user}::uuid` : Prisma.empty}
      UNION ALL
      SELECT a.user_id, lower(trim(b.display_username)), b.score_delta, NULL
      FROM wsb_banbets b LEFT JOIN reddit_accounts a
        ON a.reddit_username_normalized=lower(trim(b.display_username))
        AND a.verification_status='verified' AND a.verified_at IS NOT NULL
      WHERE ${window} AND b.confirmation='confirmed' AND NOT b.is_mock
        AND b.provider = ANY(${analyticsEligibleProvenances()}::text[])
        AND left(b.username_hash,11)<>'unresolved_' AND b.username_hash<>'anon_unknown'
        AND lower(trim(b.display_username)) ~ '^[a-z0-9_-]{3,20}$'
      ${user ? Prisma.sql`AND a.user_id=${user}::uuid` : Prisma.empty}
    )
    SELECT owner, CASE WHEN owner IS NULL THEN reddit END AS external_name,
      round(sum(banbet)::numeric,2)::float AS "banbetPoints",
      round(sum(native)::numeric,2)::float AS "nativePoints",
      round((coalesce(sum(native),0)+coalesce(sum(banbet),0))::numeric,2)::float AS "globalPoints",
      count(*)::int AS decisions
    FROM events GROUP BY owner, CASE WHEN owner IS NULL THEN reddit END`;
}

export async function readGlobal(period: YoloPeriod, page: number, size: number) {
  const now = new Date();
  const meta = { period, periodLabel: yoloPeriodBounds(period, now).label, enabled: globalEnabled() };
  if (!meta.enabled) return { data: [], meta };
  const rows = await prisma.$queryRaw<Array<{
    owner: string | null; handle: string; rank: number; banbetPoints: number | null;
    nativePoints: number | null; globalPoints: number
  }>>(globalQuery(period, now, page, size));
  const { attach } = await import("../../community/profiles.js");
  return { data: await attach(rows.slice(0, size)), meta: { ...meta, more: rows.length > size } };
}

export function globalQuery(period: YoloPeriod, now: Date, page: number, size: number) {
  return Prisma.sql`
    WITH totals AS (${competitiveScores(period, now)})
    SELECT t.owner, 'u/'||t.external_name handle, t."banbetPoints", t."nativePoints", t."globalPoints",
      (row_number() OVER (ORDER BY t."globalPoints" DESC, t.decisions DESC, t.owner, t.external_name))::int rank
    FROM totals t LEFT JOIN community_profiles p ON p.user_id=t.owner
    WHERE NOT coalesce(p.blocked,false) AND t.decisions>=${YOLO_SCORE_CONFIG.minResolvedBetsForRanking}
    ORDER BY rank LIMIT ${size + 1} OFFSET ${(page - 1) * size}`;
}
