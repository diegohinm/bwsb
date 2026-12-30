import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Prisma } from "@prisma/client";
import { bigintToJson, toDbRow } from "../rows.js";

describe("toDbRow: values must survive JSON.stringify", () => {
  test("bigint columns become exact numbers, so the row serializes", () => {
    const row = toDbRow("MarketSnapshots", {
      ticker: "GME",
      volume: 9_876_543_210n,
      avgVolume: null,
      price: new Prisma.Decimal("101.25"),
    });
    assert.deepEqual(row, { ticker: "GME", volume: 9_876_543_210, avg_volume: null, price: 101.25 });
    assert.doesNotThrow(() => JSON.stringify(row));
  });

  test("a bigint id maps to its column and stays a number", () => {
    const row = toDbRow<{ id: unknown; reddit_post_id: string }>("TickerMentions", {
      id: 42n,
      redditPostId: "t3_x",
    });
    assert.equal(row.id, 42);
    assert.equal(row.reddit_post_id, "t3_x");
  });

  test("beyond 2^53 a bigint becomes a decimal string, never a rounded number", () => {
    assert.equal(bigintToJson(9_007_199_254_740_991n), 9_007_199_254_740_991);
    assert.equal(bigintToJson(9_007_199_254_740_993n), "9007199254740993");
    assert.equal(bigintToJson(-9_007_199_254_740_993n), "-9007199254740993");
  });
});
