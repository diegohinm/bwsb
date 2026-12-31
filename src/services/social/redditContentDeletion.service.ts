import { Prisma } from "@prisma/client";

import { prisma } from "../../lib/prisma.js";
import { bumpCacheVersions } from "../cache/cacheVersions.js";
import { stripFullnamePrefix } from "./redditPermalink.js";

/**
 * REMOVING REDDIT CONTENT THAT MUST NO LONGER BE SHOWN — prepared, not run.
 *
 * Separate from retention on purpose: retention expires content by age;
 * deletion removes a SPECIFIC post or comment (deleted by its author, removed
 * by a moderator, an account deleted, a provider or Reddit notice), whatever
 * its age, and must work while retention stays disabled.
 *
 * REDACTION IN PLACE, NOT A ROW DELETE. The row stays as a tombstone with its
 * text replaced by Reddit's own `[deleted]` marker (and, when required, its
 * author reference cleared). A deleted row would simply be re-created by the
 * next ingestion pass from a provider that still holds a copy; a tombstone is
 * matched by the ingestion upsert, whose update branch never writes title or
 * body back, and which skips re-deriving badges for a redacted row. Every
 * public serializer treats the marker as removed content: no title, no
 * preview, no author (redditContentPresentation.service.ts).
 *
 * Then, so nothing stale survives anywhere:
 *   - a `deleted_or_changed_content_events` row, which the live Discussion
 *     stream already turns into deletedPost/deletedComment for open clients;
 *   - a bump of the `reddit.content` cache namespace, on which every API
 *     process drops its cached Reddit responses at its next poll.
 *
 * Normalized competitive records (wsb_banbets) keep their structured fields;
 * an account deletion clears their display username.
 *
 * DRY RUN BY DEFAULT. `execute: true` is the only path that writes.
 */

export const REDACTION_MARKER = "[deleted]";

export type DeletionReason = "author_deleted" | "moderator_removed" | "account_deleted" | "provider_notice" | "reddit_notice";

export type DeletionRequest = {
  kind: "post" | "comment";
  /** Bare Reddit id or fullname (`t1_…`, `t3_…`). */
  redditId: string;
  reason: DeletionReason;
};

export type DeletionPlan = {
  execute: boolean;
  requested: number;
  matched: { socialPosts: number; socialComments: number; redditPosts: number; redditComments: number; banbets: number };
  redacted: number;
};

function ids(requests: readonly DeletionRequest[], kind: "post" | "comment"): { bare: string[]; full: string[] } {
  const prefix = kind === "post" ? "t3_" : "t1_";
  const bare = [...new Set(requests.filter((r) => r.kind === kind).map((r) => stripFullnamePrefix(r.redditId)).filter((v): v is string => !!v))];
  return { bare, full: bare.map((b) => `${prefix}${b}`) };
}

export async function redactRedditContent(
  requests: readonly DeletionRequest[],
  options: { execute?: boolean } = {},
): Promise<DeletionPlan> {
  const execute = options.execute === true;
  const posts = ids(requests, "post");
  const comments = ids(requests, "comment");
  const accountReasons = new Set(requests.filter((r) => r.reason === "account_deleted").map((r) => stripFullnamePrefix(r.redditId)));

  const postWhere = { OR: [{ externalId: { in: posts.bare } }, { redditId: { in: [...posts.bare, ...posts.full] } }] };
  const commentWhere = { OR: [{ externalId: { in: comments.bare } }, { redditId: { in: [...comments.bare, ...comments.full] } }] };
  const banbetWhere = {
    OR: [
      { redditCommentId: { in: [...comments.bare, ...comments.full] } },
      { botReplyCommentId: { in: [...comments.bare, ...comments.full] } },
    ],
  };

  const [socialPosts, socialComments, redditPosts, redditComments, banbets] = await Promise.all([
    prisma.socialPosts.count({ where: postWhere }),
    prisma.socialComments.count({ where: commentWhere }),
    prisma.redditPosts.count({ where: { redditPostId: { in: [...posts.bare, ...posts.full] } } }),
    prisma.redditComments.count({ where: { redditCommentId: { in: [...comments.bare, ...comments.full] } } }),
    prisma.wsbBanbets.count({ where: banbetWhere }),
  ]);
  const matched = { socialPosts, socialComments, redditPosts, redditComments, banbets };
  const plan: DeletionPlan = { execute, requested: requests.length, matched, redacted: 0 };
  if (!execute) return plan;

  // Account deletions also clear the author reference; content removals keep
  // the pseudonym (it identifies nobody and keeps the thread readable).
  const clearAuthor = (bare: string) => accountReasons.has(bare);
  let redacted = 0;
  await prisma.$transaction(async (tx) => {
    redacted += (await tx.socialPosts.updateMany({ where: postWhere, data: { title: null, body: REDACTION_MARKER } })).count;
    redacted += (await tx.socialComments.updateMany({ where: commentWhere, data: { body: REDACTION_MARKER } })).count;
    const authorPosts = posts.bare.filter(clearAuthor);
    const authorComments = comments.bare.filter(clearAuthor);
    if (authorPosts.length > 0) {
      await tx.socialPosts.updateMany({
        where: { OR: [{ externalId: { in: authorPosts } }, { redditId: { in: authorPosts.map((b) => `t3_${b}`) } }] },
        data: { authorHash: null },
      });
    }
    if (authorComments.length > 0) {
      await tx.socialComments.updateMany({
        where: { OR: [{ externalId: { in: authorComments } }, { redditId: { in: authorComments.map((b) => `t1_${b}`) } }] },
        data: { authorHash: null },
      });
      await tx.wsbBanbets.updateMany({
        where: { redditCommentId: { in: [...authorComments, ...authorComments.map((b) => `t1_${b}`)] } },
        data: { displayUsername: null },
      });
    }
    redacted += (await tx.redditPosts.updateMany({
      where: { redditPostId: { in: [...posts.bare, ...posts.full] } },
      data: { title: REDACTION_MARKER, bodyExcerpt: null, rawData: Prisma.DbNull },
    })).count;
    redacted += (await tx.redditComments.updateMany({
      where: { redditCommentId: { in: [...comments.bare, ...comments.full] } },
      data: { bodyExcerpt: null },
    })).count;
    const events = requests.map((r) => ({
      contentType: r.kind,
      redditPostId: r.kind === "post" ? stripFullnamePrefix(r.redditId) : null,
      redditCommentId: r.kind === "comment" ? stripFullnamePrefix(r.redditId) : null,
      eventType: r.reason === "moderator_removed" ? "removed" : "deleted",
      detail: { reason: r.reason, source: "redactRedditContent" },
    }));
    if (events.length > 0) await tx.deletedOrChangedContentEvents.createMany({ data: events });
  });
  await bumpCacheVersions(["reddit.content"]);
  return { ...plan, redacted };
}
