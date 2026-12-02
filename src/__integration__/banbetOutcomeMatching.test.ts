// FIRST: refuses unless TEST_DATABASE=true and the test project is configured.
import "./requireTestDatabase.js";

import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";

import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { hashAuthor } from "../repositories/redditContent.repository.js";
import { ingestBanbetsFromBot } from "../services/arena/banbetIngest.service.js";

/**
 * TWO PEOPLE, THE SAME BET, ONE VERDICT. WHOSE IS IT?
 *
 * THE SCENARIO THIS SUITE EXISTS FOR. Two redditors post `!banbet AMD +5% 1d`
 * seconds apart. The bot confirms both, and both confirmations are IDENTICAL in
 * everything they publish: ticker, entry price, target price, direction, and a
 * creation window a day wide. When one of them wins, the published terms cannot
 * tell the two bets apart -- only the handle in the outcome message can.
 *
 * Get this wrong and one trader's win lands on another trader's row, which is
 * the single most damaging thing a leaderboard can do: it is wrong, it is
 * invisible, and it is about a named person.
 *
 * WHAT IS PINNED HERE:
 *   - a verdict naming a user settles THAT user's bet and leaves the other open
 *   - the second verdict then settles the second bet
 *   - a verdict for somebody with no matching bet does not steal either of
 *     them; it becomes an independent historical record
 *   - replaying a verdict changes nothing
 *   - two bets that are identical AND both unattributed are left alone as
 *     ambiguous rather than resolved by guesswork
 *
 * Every row is written by the test, under ids no Reddit comment could have, and
 * removed again afterwards.
 */

const MARKER = "integration_match_";
const BOT = "verified-trader";
const ALICE = "integration_match_alice";
const BOB = "integration_match_bob";
const CAROL = "integration_match_carol";

/** Far enough in the past that no real row shares the window. */
const BASE = new Date("2026-02-10T15:00:00.000Z");

/**
 * NOT SETTLED. A bet past its deadline with no verdict is moved to
 * `awaiting_outcome`, which is still an unsettled bet -- these fixtures sit in
 * February, so by the time the suite runs they are all past their deadline.
 * What every assertion below cares about is that the bot has not called them,
 * and that is what this expresses.
 */
const LIVE = ["open", "awaiting_outcome"];
const at = (minutes: number) => new Date(BASE.getTime() + minutes * 60_000);

/** The bot's confirmation, in its real published shape. */
function createdBody(ticker: string, entry: string, target: string, move: string): string {
  return (
    `**BanBet Created** ▲ | **Record:** 4W - 1L\n\n` +
    `| Ticker | Target | Entry | Move | Expires |\n|:---:|:---:|:---:|:---:|:---:|\n` +
    `| **${ticker}** | $${target} (above) | $${entry} | ${move} | 6 hours |`
  );
}

/** The bot's verdict, in its real published shape -- linked handle and all. */
function wonBody(
  handle: string,
  ticker: string,
  entry: string,
  target: string,
  move: string,
  ran: string,
): string {
  return (
    `**BanBet Won** — [u/${handle}](https://www.reddit.com/user/${handle}) ([5W - 2L, 71%](https://example.invalid/x))\n\n` +
    `| Ticker | Entry → Target | Move | Time | Result |\n|:---:|:---:|:---:|:---:|:---:|\n` +
    `| [**${ticker}**](https://example.invalid/t) ▲ | $${entry} → $${target} | ${move} | ${ran} | Won |`
  );
}

/** A comment attributed to a given author, as the collectors store them. */
async function comment(params: {
  id: string;
  author: string | null;
  body: string;
  postedAt: Date;
  parentCommentId?: string | null;
}): Promise<void> {
  await prisma.socialComments.create({
    data: {
      externalId: params.id,
      provider: "arctic_shift",
      source: "arctic_shift",
      subreddit: "wallstreetbets",
      body: params.body,
      authorHash: params.author === null ? hashAuthor(null) : hashAuthor(params.author),
      tickers: [],
      postedAt: params.postedAt,
      // Fetched now, so the processing checkpoint cannot have passed them.
      fetchedAt: new Date(),
      parentCommentId: params.parentCommentId ?? null,
      redditId: params.id,
    },
  });
}

async function clean(): Promise<void> {
  await prisma.wsbBanbets.deleteMany({
    where: { OR: [{ externalId: { contains: MARKER } }, { ticker: { in: ["MTCH", "MTCX"] } }] },
  });
  await prisma.socialComments.deleteMany({ where: { externalId: { startsWith: MARKER } } });
}

/** Process only this suite's window, so no real message is touched. */
async function ingest() {
  return ingestBanbetsFromBot({
    limit: 200,
    from: new Date(BASE.getTime() - 60_000),
    to: at(600),
  });
}

async function banbets(ticker: string) {
  return prisma.wsbBanbets.findMany({
    where: { ticker },
    orderBy: { createdAt: "asc" },
    select: {
      externalId: true,
      status: true,
      usernameHash: true,
      displayUsername: true,
      outcomeCommentId: true,
      scoreDelta: true,
      createdAtEstimated: true,
    },
  });
}

before(clean);
afterEach(clean);
after(async () => {
  await clean();
  await disconnectPrisma();
});

describe("two users, identical published terms", () => {
  /**
   * Both bets exist and are open; the bot then declares ALICE the winner.
   */
  async function twoIdenticalBets(): Promise<void> {
    // The wagers themselves, so each confirmation has a parent to be attributed
    // to -- which is exactly the evidence that makes the two bets separable.
    await comment({
      id: `${MARKER}cmd_alice`,
      author: ALICE,
      body: "!banbet MTCH +5% 1d",
      postedAt: at(0),
    });
    await comment({
      id: `${MARKER}cmd_bob`,
      author: BOB,
      body: "!banbet MTCH +5% 1d",
      postedAt: at(1),
    });
    await comment({
      id: `${MARKER}created_alice`,
      author: BOT,
      body: createdBody("MTCH", "100.00", "105.00", "+5.0%"),
      postedAt: at(1),
      parentCommentId: `${MARKER}cmd_alice`,
    });
    await comment({
      id: `${MARKER}created_bob`,
      author: BOT,
      body: createdBody("MTCH", "100.00", "105.00", "+5.0%"),
      postedAt: at(2),
      parentCommentId: `${MARKER}cmd_bob`,
    });
    await ingest();
  }

  it("stores both bets as two separate records, attributed to two people", async () => {
    await twoIdenticalBets();
    const rows = await banbets("MTCH");
    assert.equal(rows.length, 2, "identical terms must not collapse into one bet");
    assert.equal(rows.filter((r) => LIVE.includes(r.status)).length, 2);
    const hashes = new Set(rows.map((r) => r.usernameHash));
    assert.equal(hashes.size, 2, "the two bets must belong to two different bettors");
    assert.ok(hashes.has(hashAuthor(ALICE)));
    assert.ok(hashes.has(hashAuthor(BOB)));
  });

  it("settles only the bet of the user the verdict names", async () => {
    await twoIdenticalBets();
    await comment({
      id: `${MARKER}won_alice`,
      author: BOT,
      body: wonBody(ALICE, "MTCH", "100.00", "105.00", "+5.0%", "2h 10m"),
      postedAt: at(140),
    });
    await ingest();

    const rows = await banbets("MTCH");
    assert.equal(rows.length, 2, "no third record may appear");
    const alice = rows.find((r) => r.usernameHash === hashAuthor(ALICE));
    const bob = rows.find((r) => r.usernameHash === hashAuthor(BOB));
    assert.ok(alice && bob);
    assert.equal(alice.status, "won", "Alice's bet is the one the bot called");
    assert.equal(alice.displayUsername, ALICE);
    assert.equal(alice.outcomeCommentId, `${MARKER}won_alice`);
    assert.ok(alice.scoreDelta !== null, "a settled win must carry a score");
    assert.ok(LIVE.includes(bob.status), "Bob's identical bet must NOT have been settled");
    assert.equal(bob.outcomeCommentId, null);
    assert.equal(bob.scoreDelta, null);
  });

  it("settles the second bet when its own verdict arrives", async () => {
    await twoIdenticalBets();
    await comment({
      id: `${MARKER}won_alice`,
      author: BOT,
      body: wonBody(ALICE, "MTCH", "100.00", "105.00", "+5.0%", "2h 10m"),
      postedAt: at(140),
    });
    await comment({
      id: `${MARKER}won_bob`,
      author: BOT,
      body: wonBody(BOB, "MTCH", "100.00", "105.00", "+5.0%", "3h 5m"),
      postedAt: at(190),
    });
    await ingest();

    const rows = await banbets("MTCH");
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === "won"));
    const ids = new Set(rows.map((r) => r.outcomeCommentId));
    assert.equal(ids.size, 2, "each bet must cite its own verdict");
  });

  it("does not steal either bet for a third user with no bet of their own", async () => {
    await twoIdenticalBets();
    await comment({
      id: `${MARKER}won_carol`,
      author: BOT,
      body: wonBody(CAROL, "MTCH", "100.00", "105.00", "+5.0%", "1h 30m"),
      postedAt: at(95),
    });
    await ingest();

    const rows = await banbets("MTCH");
    // Carol's verdict is authoritative and self-contained, so it is kept -- as
    // a RECONSTRUCTED record of its own, flagged as such, not by taking over a
    // bet that belongs to somebody else.
    assert.equal(rows.length, 3);
    const alice = rows.find((r) => r.usernameHash === hashAuthor(ALICE));
    const bob = rows.find((r) => r.usernameHash === hashAuthor(BOB));
    const carol = rows.find((r) => r.usernameHash === hashAuthor(CAROL));
    assert.ok(alice && bob && carol);
    assert.ok(LIVE.includes(alice.status), "Alice's bet must be untouched");
    assert.ok(LIVE.includes(bob.status), "Bob's bet must be untouched");
    assert.equal(carol.status, "won");
    assert.equal(carol.createdAtEstimated, true, "a reconstructed start must be flagged");
    assert.equal(carol.outcomeCommentId, `${MARKER}won_carol`);
  });

  it("changes nothing when the same verdict is processed again", async () => {
    await twoIdenticalBets();
    await comment({
      id: `${MARKER}won_alice`,
      author: BOT,
      body: wonBody(ALICE, "MTCH", "100.00", "105.00", "+5.0%", "2h 10m"),
      postedAt: at(140),
    });
    await ingest();
    const first = await banbets("MTCH");

    const again = await ingest();
    const second = await banbets("MTCH");

    assert.deepEqual(second, first, "a replayed run must be a no-op");
    assert.ok(again.duplicateMessages >= 1, "the replay must be reported as a duplicate");
  });
});

describe("when the record genuinely cannot say", () => {
  it("leaves two unattributed identical bets alone rather than guessing", async () => {
    // Two confirmations whose parent comments were never collected: neither bet
    // has a bettor, so the verdict's handle cannot pick between them.
    await comment({
      id: `${MARKER}created_x1`,
      author: BOT,
      body: createdBody("MTCX", "200.00", "210.00", "+5.0%"),
      postedAt: at(1),
      parentCommentId: `${MARKER}missing_1`,
    });
    await comment({
      id: `${MARKER}created_x2`,
      author: BOT,
      body: createdBody("MTCX", "200.00", "210.00", "+5.0%"),
      postedAt: at(2),
      parentCommentId: `${MARKER}missing_2`,
    });
    await ingest();

    const before = await banbets("MTCX");
    assert.equal(before.length, 2);
    assert.ok(
      before.every((r) => r.usernameHash.startsWith("unresolved_")),
      "an unknown bettor gets a key of its own, never a shared placeholder",
    );
    assert.equal(
      new Set(before.map((r) => r.usernameHash)).size,
      2,
      "two unknown bettors must not be merged into one fictional trader",
    );

    await comment({
      id: `${MARKER}won_x`,
      author: BOT,
      body: wonBody(ALICE, "MTCX", "200.00", "210.00", "+5.0%", "4h"),
      postedAt: at(240),
    });
    const result = await ingest();

    const after_ = await banbets("MTCX");
    assert.equal(after_.length, 2, "no record may be invented while this is ambiguous");
    assert.ok(
      after_.every((r) => LIVE.includes(r.status)),
      "neither bet may be settled on a coin flip",
    );
    assert.equal(result.ambiguousResults, 1, "the ambiguity must be reported, not hidden");
  });

  it("refuses to settle a bet that already belongs to someone else", async () => {
    await comment({
      id: `${MARKER}cmd_bob`,
      author: BOB,
      body: "!banbet MTCH +5% 1d",
      postedAt: at(0),
    });
    await comment({
      id: `${MARKER}created_bob`,
      author: BOT,
      body: createdBody("MTCH", "100.00", "105.00", "+5.0%"),
      postedAt: at(1),
      parentCommentId: `${MARKER}cmd_bob`,
    });
    await ingest();

    // ALICE's verdict, on terms identical to BOB's open bet. A unique candidate
    // is NOT automatically the right one: the identifying evidence says it is
    // somebody else's.
    await comment({
      id: `${MARKER}won_alice`,
      author: BOT,
      body: wonBody(ALICE, "MTCH", "100.00", "105.00", "+5.0%", "2h"),
      postedAt: at(130),
    });
    const result = await ingest();

    const rows = await banbets("MTCH");
    const bob = rows.find((r) => r.usernameHash === hashAuthor(BOB));
    const alice = rows.find((r) => r.usernameHash === hashAuthor(ALICE));
    assert.ok(bob);
    assert.ok(LIVE.includes(bob.status), "Bob's bet must not absorb Alice's result");
    assert.ok(alice, "Alice's verdict is still kept, as a record of its own");
    assert.equal(alice.status, "won");
    assert.equal(alice.createdAtEstimated, true);
    assert.ok(
      result.identityConflictsRejected >= 1,
      "the refusal must be counted, so it is visible in the job metadata",
    );
  });
});
