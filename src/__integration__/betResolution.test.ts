import "./requireTestDatabase.js";
// Championship rows are terms-locked once published (protect_championship), so
// they cannot be cleaned up: a throwaway database only.
import "./requireDisposableDatabase.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";

import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { resolveDueYoloBets } from "../services/arena/betResolution.service.js";
import { databentoCandleCoverageKey } from "../services/market-data/providers/databentoMarketData.provider.js";

/**
 * Prediction resolution against real PostgreSQL: coverage rows, stored bars,
 * the yolo_bets status CHECK, and the championship settlement guard together.
 *
 *   - a bet whose window is fully verified and never touched is LOST and scored;
 *   - a bet whose window is only partly downloaded stays ACTIVE and unscored
 *     (pending verification) — no points either way;
 *   - while it is pending the championship cannot be finalized, and the bettor
 *     holds no rank, so no prize can follow from an unproven outcome;
 *   - once the missing minutes are verified the next sweep settles it and the
 *     championship can be finalized.
 *
 * Times are a real past session: 2026-09-01, regular hours 13:30Z → 20:00Z.
 */

const KEY = databentoCandleCoverageKey("1m");
const TICKER = `RS${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;
const ENTRY = new Date("2026-09-01T14:00:00Z");
const EXPIRY = new Date("2026-09-01T19:00:00Z");
const NOW = new Date("2026-09-02T02:00:00Z");

after(async () => {
  await disconnectPrisma();
});

async function user(): Promise<string> {
  const id = randomUUID();
  await prisma.$executeRaw`insert into app_users(id,email,email_normalized) values(${id}::uuid,${id},${id})`;
  return id;
}

const freshTicker = (prefix: string) => `${prefix}${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`;

async function bet(userId: string, ticker = TICKER): Promise<string> {
  const id = randomUUID();
  await prisma.$executeRaw`insert into yolo_bets(id,user_id,ticker,created_at,entry_timestamp,market_data_timestamp,entry_price,target_price,direction,status,expires_at,volatility_at_entry)
    values(${id}::uuid,${userId}::uuid,${ticker},${ENTRY},${ENTRY},${ENTRY},100,110,'up','active',${EXPIRY},0.4)`;
  return id;
}

async function bars(minutes: { at: string; high: number }[]): Promise<void> {
  await prisma.marketCandle.createMany({
    data: minutes.map((m) => ({
      ticker: TICKER,
      interval: "1m",
      timestamp: new Date(m.at),
      open: 101,
      high: m.high,
      low: 100,
      close: 102,
      volume: 100,
      provider: KEY.provider,
    })),
  });
}

async function verify(start: string, end: string, records: number): Promise<void> {
  await prisma.marketDataCoverage.create({
    data: {
      provider: KEY.provider,
      dataset: KEY.dataset,
      dataSchema: KEY.schema,
      interval: KEY.interval,
      symbol: TICKER,
      rangeStart: new Date(start),
      rangeEnd: new Date(end),
      status: records > 0 ? "covered" : "empty",
      records,
      publishedThrough: new Date("2026-09-02T05:00:00Z"),
    },
  });
}

const row = (id: string) =>
  prisma.yoloBets.findUniqueOrThrow({
    where: { id },
    select: { status: true, scoreDelta: true, resolvedAt: true, resultPrice: true },
  });

describe("prediction resolution with incomplete coverage", () => {
  test("a partly downloaded window stays pending, scores nothing, and blocks championship settlement", async () => {
    const userA = await user();
    const userB = await user();
    const [champ] = await prisma.$queryRaw<{ id: string }[]>`
      insert into championships(kind,starts_at,ends_at,cutoff,min_seconds,max_seconds,minimum_age,countries,tickers,rules,pool,approved,funded,published)
      values('weekly',${new Date(`2026-09-01T00:00:${String(Math.floor(Math.random() * 60)).padStart(2, "0")}Z`)},'2026-09-02T00:00:00Z','2026-09-02T00:00:00Z',60,86400,18,ARRAY['US'],ARRAY[${TICKER}],'resolution test',10000,true,true,true)
      returning id::text`;
    for (const u of [userA, userB]) {
      await prisma.$executeRaw`insert into championship_entries(championship_id,user_id,country,accepted_at)
        values(${champ!.id}::uuid,${u}::uuid,'US','2026-09-01T12:00:00Z')`;
    }
    const betA = await bet(userA);
    const betB = await bet(userB);
    // Same ticker and window. The morning was downloaded and is quiet; the
    // afternoon, where the target may have printed, was never downloaded.
    await bars([
      { at: "2026-09-01T14:00:00Z", high: 104 },
      { at: "2026-09-01T15:30:00Z", high: 106 },
    ]);
    await verify("2026-09-01T13:30:00Z", "2026-09-01T16:00:00Z", 2);

    const first = await resolveDueYoloBets(NOW);
    assert.ok(first.pendingByReason.incomplete_coverage >= 2, JSON.stringify(first));
    for (const id of [betA, betB]) {
      const r = await row(id);
      assert.equal(r.status, "active", "an unproven miss must not be recorded as lost");
      assert.equal(r.scoreDelta, null, "a pending bet earns and loses nothing");
      assert.equal(r.resolvedAt, null);
    }

    const [ranks] = await prisma.$queryRaw<{ ranked: number; total: number }[]>`
      select count(rank)::int as ranked, count(*)::int as total from championship_ranks where championship_id=${champ!.id}::uuid`;
    assert.deepEqual(ranks, { ranked: 0, total: 2 }, "a pending bet cannot rank anyone");
    await assert.rejects(
      prisma.$executeRaw`update championships set finalized=true where id=${champ!.id}::uuid`,
      /must be published, ended and settled/,
    );

    // The afternoon is downloaded and verified quiet: both misses are proven.
    await bars([{ at: "2026-09-01T18:59:00Z", high: 108 }]);
    await verify("2026-09-01T16:00:00Z", "2026-09-01T20:00:00Z", 1);

    await resolveDueYoloBets(NOW);
    for (const id of [betA, betB]) {
      const r = await row(id);
      assert.equal(r.status, "lost");
      assert.equal(r.resolvedAt?.toISOString(), EXPIRY.toISOString());
      assert.ok(r.scoreDelta !== null && Number(r.scoreDelta) < 0, "a proven miss is scored");
      assert.equal(Number(r.resultPrice), 102);
    }

    // Every bet settled: the championship may now be finalized.
    await prisma.$executeRaw`update championships set finalized=true where id=${champ!.id}::uuid`;
    const [final] = await prisma.$queryRaw<{ finalized: boolean }[]>`
      select finalized from championships where id=${champ!.id}::uuid`;
    assert.equal(final!.finalized, true);
  });

  test("a confirmed touch on partial coverage wins; resolution is idempotent", async () => {
    const ticker = freshTicker("TW");
    const id = await bet(await user(), ticker);
    // One downloaded minute and no coverage row for any of the window.
    await prisma.marketCandle.create({
      data: {
        ticker, interval: "1m", timestamp: new Date("2026-09-01T17:00:00Z"),
        open: 105, high: 111, low: 104, close: 106, volume: 10, provider: KEY.provider,
      },
    });
    await resolveDueYoloBets(NOW);
    const won = await row(id);
    assert.equal(won.status, "won");
    assert.equal(won.resolvedAt?.toISOString(), "2026-09-01T17:00:00.000Z");
    assert.equal(Number(won.resultPrice), 111);
    assert.ok(won.scoreDelta !== null && Number(won.scoreDelta) > 0);

    // A second sweep only reads active bets: the settled one is untouched.
    await resolveDueYoloBets(NOW);
    assert.deepEqual(await row(id), won);
  });

  test("bars from another provider are not evidence", async () => {
    const other = freshTicker("MK");
    const id = await bet(await user(), other);
    await prisma.marketCandle.create({
      data: {
        ticker: other, interval: "1m", timestamp: new Date("2026-09-01T15:00:00Z"),
        open: 105, high: 120, low: 104, close: 118, volume: 10, provider: "mock",
      },
    });
    const result = await resolveDueYoloBets(NOW);
    assert.ok(result.pendingByReason.no_market_data >= 1, JSON.stringify(result));
    assert.equal((await row(id)).status, "active");
  });
});
