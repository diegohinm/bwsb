import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

/**
 * YOLO Bets Feed — ORDER BY PUBLICATION TIME, and say where that time came from.
 *
 * Audit 2026-12-21 (QA-005): the feed was ordered by `created` with nothing in
 * the contract stating that `created` is the Reddit publication time rather
 * than our insertion time — and the banbet ingest could, for a confirmation
 * without a Reddit posted_at, fall back to `fetchedAt`. Verified read-only on
 * 2026-12-22: 648 of 906 confirmed banbets carry exactly the bot comment's
 * posted_at, 258 are estimates from an outcome (flagged), 0 carried a fetch
 * time. These checks keep it that way. The SQL is raw, so they read the source.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(here, rel), "utf8");

describe("bets feed contract", () => {
  const sql = read("../predictions.ts");

  it("exposes publishedAt and its provenance on every row", () => {
    assert.match(sql, /created AS "publishedAt",published_source AS "publishedAtSource"/);
    assert.match(sql, /'yolopulse_entry'::text AS published_source/);
    assert.match(
      sql,
      /CASE WHEN b\.created_at_estimated THEN 'estimated_from_outcome' ELSE 'reddit_confirmation' END/,
    );
  });

  it("orders the feed by publication time, newest first", () => {
    assert.match(sql, /"publishedAt" DESC,id,source/);
    assert.doesNotMatch(sql, /ORDER BY[^\n]*fetched_at/);
  });
});

describe("banbet ingest dating", () => {
  const ingest = read("../banbetIngest.service.ts");

  it("never dates a confirmation by when it was fetched", () => {
    // (An OUTCOME keeps its fallback: the official verdict is the primary
    // datum and must not be dropped over its timestamp.)
    assert.doesNotMatch(ingest, /const createdAt = row\.postedAt \?\? row\.fetchedAt/);
    assert.match(ingest, /if \(!row\.postedAt\) \{\s*r\.missingPublishedAt \+= 1;/);
    assert.match(ingest, /const createdAt = row\.postedAt;/);
  });
});
