import { attach } from "../../community/profiles.js";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma.js";
import type { Request } from "express";
import { toAuthorHandle } from "../../realtime/discussionEvents.js";
import {
  provenancesPermitting,
  safeRedditLink,
  usernamesAllowedFor,
} from "../social/redditContentPresentation.service.js";

export function offset(page: unknown) {
  return (Math.min(100000, Math.max(1, Math.floor(Number(page) || 1))) - 1) * 25;
}

export async function predictions(req: Request) {
  const q = req.query;
  const filters: Prisma.Sql[] = [Prisma.sql`true`];
  if (q.type === "banbet" || q.type === "yolopulse") filters.push(Prisma.sql`source=${q.type}`);
  if (q.mine === "1") filters.push(Prisma.sql`owner=${req.user!.id}::uuid`);
  if (typeof q.tournament === "string")
    filters.push(
      Prisma.sql`source='yolopulse' AND id IN (SELECT id FROM championship_bets WHERE championship_id::text=${q.tournament})`,
    );
  if (typeof q.status === "string" && q.status)
    filters.push(
      q.status === "expired"
        ? Prisma.sql`status IN ('expired','unresolved')`
        : Prisma.sql`status=${q.status}`,
    );
  if (typeof q.ticker === "string" && q.ticker)
    filters.push(Prisma.sql`ticker=${q.ticker.trim().toUpperCase()}`);
  if (q.direction === "Bullish") filters.push(Prisma.sql`move>0`);
  if (q.direction === "Bearish") filters.push(Prisma.sql`move<0`);
  if (q.min && Number.isFinite(Number(q.min))) filters.push(Prisma.sql`abs(move)>=${Number(q.min)}`);
  for (const key of ["from", "to"] as const) {
    const date = new Date(String(q[key]));
    if (Number.isFinite(date.getTime()))
      filters.push(
        key === "from"
          ? Prisma.sql`created>=${date}`
          : Prisma.sql`created<${new Date(date.getTime() + 86400000)}`,
      );
  }
  const top = q.sort === "top";
  if (top) filters.push(Prisma.sql`score>0 AND status IN ('won','lost')`);
  // A Banbet is a record DERIVED from Reddit comments: listed only where its
  // provenance is cleared for at least METADATA_ONLY. Filtered in SQL so a
  // page is still 25 rows, not 25 minus whatever was withheld.
  filters.push(
    Prisma.sql`(source='yolopulse' OR provenance = ANY(${provenancesPermitting("metadata_only")}::text[]))`,
  );
  const rows = await attach(
    await prisma.$queryRaw<
      { owner: string | null; handle: string; source: string; provenance: string | null; user_hash: string | null; url: string | null; resultUrl: string | null; redditAuthor: string | null }[]
    >`
 WITH bets AS (
 SELECT b.id,'yolopulse' AS source,b.user_id AS owner,
 'Trader'::text AS handle,NULL::text AS avatar,
 b.ticker,b.entry_price AS entry,b.target_price AS target,
 -- Past its deadline and still active = the resolver could not prove the
 -- outcome yet (see betResolution.service): shown as such, never as running.
 CASE WHEN b.status='active' AND b.expires_at<=now() THEN 'pending_verification' ELSE b.status END AS status,b.created_at AS created,b.expires_at AS expires,b.score_delta AS score,NULL::text AS url,b.resolved_at AS resolved,b.scoring_version AS version,NULL::int AS duration,false AS estimated,
 NULL::text AS result_url,
 'yolopulse_entry'::text AS published_source,
 NULL::text AS provenance,NULL::text AS user_hash
 FROM yolo_bets b JOIN app_users u ON u.id=b.user_id
 UNION ALL
 SELECT b.id,'banbet',a.user_id,
 CASE WHEN lower(trim(display_username)) IN ('','[deleted]','[removed]') OR display_username IS NULL
 THEN 'Reddit user' ELSE trim(display_username) END,NULL,ticker,entry_price,target_price,
 CASE WHEN status='expired' AND outcome_comment_id IS NOT NULL THEN 'expired'
 WHEN status IN ('open','awaiting_outcome','pending','expired') AND expires_at<=now() THEN 'unresolved'
 WHEN status='open' THEN 'active' WHEN status='awaiting_outcome' THEN 'pending' ELSE status END,b.created_at,expires_at,CASE WHEN status IN ('won','lost') THEN score_delta END,
 CASE WHEN reddit_post_id IS NOT NULL AND reddit_comment_id IS NOT NULL THEN
 'https://www.reddit.com/r/wallstreetbets/comments/'||replace(reddit_post_id,'t3_','')||'/_/'||replace(reddit_comment_id,'t1_','')||'/'
 WHEN source_url LIKE '/r/%' THEN 'https://www.reddit.com'||source_url ELSE source_url END,resolved_at,scoring_version,duration_seconds,created_at_estimated,
 -- THE OFFICIAL VERDICT'S PROVENANCE: the WSB bot's outcome comment, stored by
 -- the comment sync. A won/lost/expired row links to the message that decided
 -- it; a row with no outcome comment has no verdict to link (UNRESOLVED).
 -- The permalink stored on the record first: the comment row expires under the
 -- 30-day retention of Reddit content, the record and its provenance do not.
 CASE WHEN b.outcome_comment_id IS NOT NULL THEN coalesce(b.outcome_url, oc.url) END,
 -- WHERE THE PUBLICATION TIME COMES FROM. created_at is the posted_at of the
 -- bot's Reddit confirmation (banbetIngest: never the fetch time), or, for a
 -- record rebuilt from an outcome alone, resolution minus the bot's duration.
 CASE WHEN b.created_at_estimated THEN 'estimated_from_outcome' ELSE 'reddit_confirmation' END,
 b.provider,b.username_hash
 FROM wsb_banbets b LEFT JOIN reddit_accounts a
 ON a.verification_status='verified' AND a.reddit_username_normalized=lower(trim(b.display_username))
 AND a.verified_at IS NOT NULL
 LEFT JOIN social_comments oc ON oc.external_id=b.outcome_comment_id
 WHERE confirmation='confirmed' AND NOT b.is_mock
 ), moves AS (SELECT *,CASE WHEN entry>0 THEN 100*(target-entry)/entry END AS move FROM bets)
 SELECT owner,id,source,handle,avatar,ticker,entry::float,target::float,status,created,expires,score::float,url,move::float,resolved,version,duration,estimated,
 provenance,user_hash,
 created AS "publishedAt",published_source AS "publishedAtSource",
 result_url AS "resultUrl",
 CASE WHEN source='yolopulse' THEN ARRAY(
   SELECT DISTINCT c.kind FROM championship_bets cb JOIN championships c ON c.id=cb.championship_id
   WHERE cb.id=moves.id ORDER BY c.kind
 ) END AS tournaments,
 CASE WHEN source='banbet' AND owner IS NOT NULL THEN handle END AS "redditAuthor"
 FROM moves WHERE ${Prisma.join(filters, " AND ")}
 ORDER BY ${top ? Prisma.sql`score DESC,` : Prisma.empty} "publishedAt" DESC,id,source
 LIMIT ${q.preview === "1" ? 5 : 26} OFFSET ${offset(q.page)}`,
  );
  return rows.map(presentBanbetFeedRow);
}

/**
 * The public form of one feed row. A Banbet's Reddit username is shown only
 * where its provenance is permitted usernames; otherwise the stable
 * pseudonymous handle from its hash. A Banbet a verified YOLOPulse member
 * linked to their own account keeps that member's identity (`owner` was set),
 * which is theirs to show. Links are validated; provenance and hash never
 * leave this function.
 */
function presentBanbetFeedRow<T extends { source: string; provenance: string | null; user_hash: string | null; url: string | null; resultUrl: string | null; redditAuthor: string | null; handle: string; identity?: unknown }>(
  row: T,
): Omit<T, "provenance" | "user_hash"> {
  const { provenance, user_hash, ...rest } = row;
  if (rest.source !== "banbet") return rest;
  const linked = rest.identity !== undefined && rest.identity !== null;
  const names = usernamesAllowedFor(provenance);
  return {
    ...rest,
    handle: linked || names ? rest.handle : toAuthorHandle(user_hash),
    redditAuthor: linked && names ? rest.redditAuthor : null,
    url: safeRedditLink(rest.url),
    resultUrl: safeRedditLink(rest.resultUrl),
  };
}
