// FIRST: refuses unless TEST_DATABASE=true and the test project is configured.
import "./requireTestDatabase.js";

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { hashAuthor } from "../repositories/redditContent.repository.js";
import { readYoloLeaderboard } from "../services/arena/yoloLeaderboard.service.js";
import { yoloPeriodBounds } from "../services/arena/yoloPeriods.js";
import { useTestRedditPolicy } from "../services/social/__tests__/redditPolicyFixture.js";

/**
 * DAILY, WEEKLY, MONTHLY AND ALL-TIME, EXERCISED WITH DATA.
 *
 * WHY FIXTURES AND NOT REAL BETS. A period test has to assert that a bet
 * resolved at 23:30 New York time on the last day of a month lands in THAT
 * month -- and real r/wallstreetbets data does not oblige by containing a bet
 * at every boundary one needs to check. These rows are written by the test,
 * under ids that could not be mistaken for Reddit's, and removed again
 * afterwards.
 *
 * THEY ARE NEVER PRESENTED AS REDDIT ACTIVITY. They exist inside this file for
 * the length of this suite, against the dedicated TEST project that the guard
 * above is the only way to reach. No seeding path, no script and no runtime
 * code creates them.
 *
 * WHAT IS BEING PINNED:
 *   - calendar boundaries in America/New_York, including the last instant of a
 *     month, which UTC would file under the next one
 *   - RESOLUTION time, not creation time, deciding the period
 *   - scores summed per user, per period
 *   - win rate computed per period, over DECIDED bets only
 *   - rank ordering, including a user whose period total is negative
 *   - the official rank surviving a sort by another column
 *   - pagination
 */

const MARKER = "integration_banbet_period_";
const ALICE = "integration_period_alice";
const BOB = "integration_period_bob";
const CAROL = "integration_period_carol";

/** A resolved banbet with a score, placed in time by its resolution instant. */
function fixture(params: {
  suffix: string;
  handle: string;
  ticker: string;
  status: "won" | "lost";
  resolvedAt: string;
  score: number;
  durationSeconds?: number;
  targetMove?: number;
}) {
  const resolvedAt = new Date(params.resolvedAt);
  const duration = params.durationSeconds ?? 3600;
  return {
    externalId: `${MARKER}${params.suffix}`,
    usernameHash: hashAuthor(params.handle),
    displayUsername: params.handle,
    ticker: params.ticker,
    operator: params.status === "won" ? "gte" : "lte",
    side: "bull",
    entryPrice: 100,
    targetPrice: 105,
    targetMove: params.targetMove ?? 5,
    status: params.status,
    confirmation: "confirmed",
    isMock: false,
    source: "banbet_bot",
    provider: "arctic_shift",
    subreddit: "wallstreetbets",
    createdAt: new Date(resolvedAt.getTime() - duration * 1000),
    expiresAt: resolvedAt,
    resolvedAt,
    durationSeconds: duration,
    scoreDelta: params.score,
    scoringVersion: "1",
  };
}

/**
 * A fixed instant to compute every window from: 15 September 2026, 12:00 New
 * York. Tuesday, so the week runs Mon 14th to Sun 20th.
 */
const NOW = new Date("2026-09-15T16:00:00.000Z");

async function clean(): Promise<void> {
  await prisma.wsbBanbets.deleteMany({ where: { externalId: { startsWith: MARKER } } });
}

// Banbet boards are Reddit-derived statistics, and handles are shown only when
// usernames are permitted: this suite tests the period arithmetic, so it runs
// under an explicit policy that permits both for its fixtures' provider (the
// default permits neither). In-memory, like every test policy; never .env.
let restorePolicy: () => void = () => {};

before(async () => {
  restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"], usernames: true });
  await clean();
  await prisma.wsbBanbets.createMany({
    data: [
      // ── Alice: inside today, this week and this month ──
      fixture({
        suffix: "alice_today_win",
        handle: ALICE,
        ticker: "AAA",
        status: "won",
        resolvedAt: "2026-09-15T14:00:00.000Z", // 10:00 New York, today
        score: 40,
      }),
      fixture({
        suffix: "alice_today_loss",
        handle: ALICE,
        ticker: "AAB",
        status: "lost",
        resolvedAt: "2026-09-15T15:00:00.000Z",
        score: -10,
      }),
      // A THIRD DECIDED BET TODAY, so Alice clears
      // minResolvedBetsForRanking and is RANKED rather than provisional. Two
      // bets would leave her below every ranked user whatever her score, which
      // is the intended rule and would make the ordering assertions below test
      // the wrong thing.
      fixture({
        suffix: "alice_today_win_2",
        handle: ALICE,
        ticker: "AAE",
        status: "won",
        resolvedAt: "2026-09-15T15:30:00.000Z",
        score: 5,
      }),
      // Earlier this week but not today: Monday the 14th.
      fixture({
        suffix: "alice_week_win",
        handle: ALICE,
        ticker: "AAC",
        status: "won",
        resolvedAt: "2026-09-14T18:00:00.000Z",
        score: 25,
      }),
      // Earlier this month but not this week: the 3rd.
      fixture({
        suffix: "alice_month_win",
        handle: ALICE,
        ticker: "AAD",
        status: "won",
        resolvedAt: "2026-09-03T18:00:00.000Z",
        score: 100,
      }),

      // ── Bob: a NEGATIVE day, to pin that a loss-making user still ranks ──
      fixture({
        suffix: "bob_today_loss_1",
        handle: BOB,
        ticker: "BBA",
        status: "lost",
        resolvedAt: "2026-09-15T13:00:00.000Z",
        score: -30,
      }),
      fixture({
        suffix: "bob_today_loss_2",
        handle: BOB,
        ticker: "BBB",
        status: "lost",
        resolvedAt: "2026-09-15T13:30:00.000Z",
        score: -5,
      }),
      fixture({
        suffix: "bob_today_win",
        handle: BOB,
        ticker: "BBC",
        status: "won",
        resolvedAt: "2026-09-15T13:45:00.000Z",
        score: 12,
        durationSeconds: 7200,
      }),

      // ── Carol: THE BOUNDARY CASES ──
      //
      // 2026-09-01T03:59:00Z is 23:59 on 31 AUGUST in New York. A UTC-keyed
      // month would file this under September; the board must not.
      fixture({
        suffix: "carol_last_instant_of_august",
        handle: CAROL,
        ticker: "CCA",
        status: "won",
        resolvedAt: "2026-09-01T03:59:00.000Z",
        score: 999,
      }),
      // And 2026-09-01T04:00:00Z is midnight on 1 September in New York: the
      // first instant that DOES belong to the month.
      fixture({
        suffix: "carol_first_instant_of_september",
        handle: CAROL,
        ticker: "CCB",
        status: "won",
        resolvedAt: "2026-09-01T04:00:00.000Z",
        score: 7,
      }),
    ],
  });
});

after(async () => {
  restorePolicy();
  await clean();
  await disconnectPrisma();
});

/**
 * SCOPED TO THIS SUITE'S OWN USERS.
 *
 * The TEST project holds a real, backfilled corpus -- over a thousand ranked
 * traders -- so an unscoped board buries three fixture users somewhere past
 * page fifty, and a provisional one at the very bottom. Every read here uses
 * the server's own handle search, which is also the honest way to test it: the
 * assertions are then about the aggregation, not about where the fixtures
 * happen to land among real people.
 */
const SCOPE = "integration_period_";

async function readBoard(params: {
  period: Parameters<typeof readYoloLeaderboard>[0]["period"];
  sort?: Parameters<typeof readYoloLeaderboard>[0]["sort"];
  direction?: "asc" | "desc";
  page?: number;
  pageSize?: number;
}) {
  return readYoloLeaderboard({
    type: "banbet",
    now: NOW,
    search: SCOPE,
    pageSize: 100,
    ...params,
  });
}

/** Belt and braces: a real handle could in principle contain the scope string. */
function mine<T extends { handle: string }>(rows: T[]): T[] {
  return rows.filter((r) => r.handle.startsWith(SCOPE));
}

describe("the period windows themselves", () => {
  it("keys the month on New York, so 23:59 on 31 August is not September", () => {
    const month = yoloPeriodBounds("monthly", NOW);
    assert.equal(month.start?.toISOString(), "2026-09-01T04:00:00.000Z");
    assert.equal(month.end.toISOString(), "2026-10-01T04:00:00.000Z");
  });

  it("starts the week on Monday in New York", () => {
    const week = yoloPeriodBounds("weekly", NOW);
    // 15 September 2026 is a Tuesday; the week opens at midnight on the 14th.
    assert.equal(week.start?.toISOString(), "2026-09-14T04:00:00.000Z");
  });

  it("has no start at all for all-time", () => {
    assert.equal(yoloPeriodBounds("alltime", NOW).start, null);
  });
});

describe("daily", () => {
  it("counts only bets resolved today, and sums their scores", async () => {
    const board = await readBoard({ period: "daily" });
    const rows = mine(board.rows);
    const alice = rows.find((r) => r.handle === ALICE);
    const bob = rows.find((r) => r.handle === BOB);

    assert.ok(alice, "Alice should appear on today's board");
    // 40 - 10 + 5 = 35. Her other wins resolved earlier in the week and month.
    assert.equal(alice.yoloScore, 35);
    assert.equal(alice.wins, 2);
    assert.equal(alice.losses, 1);
    // Two wins out of three DECIDED bets.
    assert.ok(Math.abs((alice.winRate ?? 0) - 66.7) < 0.05, `win rate was ${alice.winRate}`);

    assert.ok(bob, "Bob should appear even though his day is negative");
    assert.equal(bob.yoloScore, -23);
    assert.equal(bob.wins, 1);
    assert.equal(bob.losses, 2);
    assert.ok(Math.abs((bob.winRate ?? 0) - 33.3) < 0.05, `win rate was ${bob.winRate}`);
  });

  it("ranks a positive day above a negative one", async () => {
    const board = await readBoard({ period: "daily" });
    const rows = mine(board.rows);
    const aliceAt = rows.findIndex((r) => r.handle === ALICE);
    const bobAt = rows.findIndex((r) => r.handle === BOB);
    assert.ok(aliceAt >= 0 && bobAt >= 0);
    assert.ok(aliceAt < bobAt, "+35 must outrank -23");
  });

  it("leaves Carol out — her bets resolved weeks ago", async () => {
    const board = await readBoard({ period: "daily" });
    assert.equal(
      mine(board.rows).find((r) => r.handle === CAROL),
      undefined,
    );
  });
});

describe("weekly", () => {
  it("adds the earlier days of the same week and nothing before it", async () => {
    const board = await readBoard({ period: "weekly" });
    const alice = mine(board.rows).find((r) => r.handle === ALICE);
    assert.ok(alice);
    // 40 - 10 + 5 + 25 = 60. The 3 September win is in the month, not the week.
    assert.equal(alice.yoloScore, 60);
    assert.equal(alice.wins, 3);
    assert.equal(alice.losses, 1);
  });
});

describe("monthly", () => {
  it("adds everything resolved in September, New York time", async () => {
    const board = await readBoard({ period: "monthly" });
    const alice = mine(board.rows).find((r) => r.handle === ALICE);
    assert.ok(alice);
    // 40 - 10 + 5 + 25 + 100 = 160.
    assert.equal(alice.yoloScore, 160);
  });

  it("excludes 23:59 on 31 August and includes midnight on 1 September", async () => {
    const board = await readBoard({ period: "monthly" });
    const carol = mine(board.rows).find((r) => r.handle === CAROL);
    assert.ok(carol, "Carol's 1 September bet belongs to September");
    // 7, NOT 1006: the 999-point bet resolved in August by the New York clock.
    assert.equal(carol.yoloScore, 7);
    assert.equal(carol.wins, 1);
  });
});

describe("all time", () => {
  it("includes every resolved bet, August boundary case and all", async () => {
    const board = await readBoard({ period: "alltime" });
    const rows = mine(board.rows);
    const carol = rows.find((r) => r.handle === CAROL);
    const alice = rows.find((r) => r.handle === ALICE);
    assert.ok(carol && alice);
    assert.equal(carol.yoloScore, 1006);
    assert.equal(alice.yoloScore, 160);
  });

  it("ranks by cumulative score descending among ranked users", async () => {
    const board = await readBoard({ period: "alltime" });
    const scores = mine(board.rows)
      .filter((r) => !r.provisional)
      .map((r) => r.yoloScore ?? 0);
    for (let i = 1; i < scores.length; i += 1) {
      assert.ok(
        (scores[i - 1] as number) >= (scores[i] as number),
        `scores out of order: ${scores.join(", ")}`,
      );
    }
  });

  it("puts a provisional user below every ranked one, however high their score", async () => {
    const board = await readBoard({ period: "alltime" });
    const rows = mine(board.rows);
    const carol = rows.find((r) => r.handle === CAROL);
    const alice = rows.find((r) => r.handle === ALICE);
    assert.ok(carol && alice);
    // Carol has only two resolved bets, so she is NOT ranked -- and carries no
    // rank number, because "#1 (provisional)" still reads as first place.
    assert.equal(carol.provisional, true);
    assert.equal(carol.rank, null);
    assert.equal(alice.provisional, false);
    assert.ok(
      rows.indexOf(alice) < rows.indexOf(carol),
      "1006 points over two bets must not top a board",
    );
  });
});

describe("sorting and paging do not rewrite the standings", () => {
  it("keeps the YOLO Score rank when sorted by another column", async () => {
    const byScore = await readBoard({ period: "alltime" });
    const byWinRate = await readBoard({
      period: "alltime",
      sort: "winRate",
      direction: "desc",
    });

    const rankOf = (rows: typeof byScore.rows, handle: string) =>
      rows.find((r) => r.handle === handle)?.rank ?? null;

    for (const handle of [ALICE, BOB, CAROL]) {
      assert.equal(
        rankOf(byWinRate.rows, handle),
        rankOf(byScore.rows, handle),
        `${handle}'s rank changed when the table was re-sorted`,
      );
    }
  });

  it("actually reorders the rows when sorted by a column", async () => {
    // Today Alice has 2 wins and 1 loss; Bob has 1 win and 2 losses. Sorting by
    // losses therefore has to put them in the opposite order from the score.
    const byScore = await readBoard({ period: "daily" });
    const byLosses = await readBoard({
      period: "daily",
      sort: "losses",
      direction: "desc",
    });
    const order = (b: typeof byScore) => mine(b.rows).map((r) => r.handle);
    assert.deepEqual(order(byScore).slice(0, 2), [ALICE, BOB]);
    assert.deepEqual(order(byLosses).slice(0, 2), [BOB, ALICE]);
    assert.equal(byLosses.meta.sort, "losses");
    assert.equal(byLosses.meta.direction, "desc");
  });

  it("pages without losing or repeating a user", async () => {
    const all = await readBoard({ period: "alltime" });
    const total = all.meta.total;
    assert.ok(total >= 3, "the fixtures alone give three users");

    const seen = new Set<string>();
    const pageSize = 2;
    for (let page = 1; page <= Math.ceil(total / pageSize); page += 1) {
      const slice = await readBoard({ period: "alltime", page, pageSize });
      assert.equal(slice.meta.total, total, "the total must not change between pages");
      for (const row of slice.rows) {
        assert.ok(!seen.has(row.handle), `${row.handle} appeared on two pages`);
        seen.add(row.handle);
      }
    }
    assert.equal(seen.size, total);
  });

  it("searches the whole board by handle, not just the visible page", async () => {
    const found = await readYoloLeaderboard({
      type: "banbet",
      period: "alltime",
      now: NOW,
      pageSize: 100,
      search: "period_carol",
    });
    assert.equal(found.rows.length, 1);
    assert.equal(found.rows[0]?.handle, CAROL);
  });
});

describe("what the board must never show", () => {
  it("sends no internal author hash to the client", async () => {
    const board = await readBoard({ period: "alltime" });
    const serialised = JSON.stringify(board.rows);
    assert.ok(
      !serialised.includes(hashAuthor(ALICE)),
      "the author hash must not appear anywhere in the payload",
    );
    assert.ok(!/anon_[0-9a-f]{12}/.test(serialised), "an anon_ hash leaked into the payload");
    // The public handle is the key instead.
    const alice = mine(board.rows).find((r) => r.handle === ALICE);
    assert.equal(alice?.profileKey, ALICE);
  });

  it("excludes bets whose bettor was never identified", async () => {
    const suffix = "unidentified_bet";
    await prisma.wsbBanbets.create({
      data: fixture({
        suffix,
        handle: "placeholder",
        ticker: "ZZZ",
        status: "won",
        resolvedAt: "2026-09-15T14:30:00.000Z",
        score: 500,
      }),
    });
    // Strip the identity the fixture helper gave it: this is the state a
    // confirmation whose parent comment was never collected ends up in.
    await prisma.wsbBanbets.update({
      where: { externalId: `${MARKER}${suffix}` },
      data: { usernameHash: "unresolved_abc123", displayUsername: null },
    });

    const board = await readBoard({ period: "daily" });
    assert.ok(
      !board.rows.some((r) => r.yoloScore === 500),
      "an unidentified bet must not become a leaderboard row",
    );
    assert.ok(
      !board.rows.some((r) => (r.profileKey ?? "").startsWith("unresolved_")),
      "an unresolved bettor key must never be published as a profile",
    );
  });
});
