import { ACTIVE_REDDIT_COMMUNITIES } from "../config/redditCommunities.js";
import { prisma } from "../lib/prisma.js";
import { toDbRow, toDbRows } from "../lib/rows.js";
import type { RedditPost } from "../types/domain.js";
import { CONTENT_PROVENANCES } from "../config/redditContentPolicy.js";
import {
  presentContent,
  provenancesPermitting,
  safeRedditLink,
} from "../services/social/redditContentPresentation.service.js";

/**
 * Data access for reddit posts and comments.
 *
 * Rows are returned with their database column names (see lib/rows.ts) because
 * the ticker/research routes serialize them straight onto the wire.
 */
export const postsRepository = {
  async findById(redditPostId: string): Promise<RedditPost | null> {
    const row = await prisma.redditPosts.findUnique({ where: { redditPostId } });
    return row ? toDbRow<RedditPost>("RedditPosts", row) : null;
  },

  async recent(limit = 50): Promise<RedditPost[]> {
    const rows = await prisma.redditPosts.findMany({
      orderBy: { redditCreatedAt: { sort: "desc", nulls: "last" } },
      take: limit,
    });
    return toDbRows<RedditPost>("RedditPosts", rows);
  },

  /**
   * Free-text search, newest first — over text the reader would SEE only: a
   * title where the post's every source shows titles (PREVIEW and above), the
   * body excerpt only under FULL. Each result is then presented under its own
   * provenance; one not cleared for display is dropped.
   */
  async search(term: string, limit = 5) {
    const hidden = (needed: "preview" | "full") => {
      const allowed = new Set(provenancesPermitting(needed));
      return CONTENT_PROVENANCES.filter((p) => !allowed.has(p));
    };
    const visibleTo = (needed: "preview" | "full") => ({
      sources: { isEmpty: false },
      NOT: { sources: { hasSome: hidden(needed) } },
    });
    const rows = await prisma.redditPosts.findMany({
      where: {
        subreddit: { in: [...ACTIVE_REDDIT_COMMUNITIES] },
        OR: [
          { title: { contains: term, mode: "insensitive" }, ...visibleTo("preview") },
          { bodyExcerpt: { contains: term, mode: "insensitive" }, ...visibleTo("full") },
        ],
      },
      select: {
        redditPostId: true,
        subreddit: true,
        title: true,
        score: true,
        numComments: true,
        redditCreatedAt: true,
        permalink: true,
        sources: true,
      },
      orderBy: { redditCreatedAt: { sort: "desc", nulls: "last" } },
      take: limit,
    });
    return rows.flatMap((r) => {
      const shown = presentContent({ kind: "post", provenance: r.sources, title: r.title });
      if (!shown) return [];
      return [{
        reddit_post_id: r.redditPostId,
        subreddit: r.subreddit,
        title: shown.title,
        score: r.score,
        num_comments: r.numComments,
        reddit_created_at: r.redditCreatedAt?.toISOString() ?? null,
        permalink: safeRedditLink(r.permalink),
        display_mode: shown.displayMode,
      }];
    });
  },

  async commentsForPost(redditPostId: string) {
    const rows = await prisma.redditComments.findMany({
      where: { redditPostId },
      select: {
        redditCommentId: true,
        redditPostId: true,
        subreddit: true,
        authorHash: true,
        bodyExcerpt: true,
        score: true,
        redditCreatedAt: true,
      },
      orderBy: { score: "desc" },
    });
    return toDbRows("RedditComments", rows);
  },
};
