/**
 * DETERMINISTIC SYNTHETIC FIXTURES FOR THE BROWSER E2E SUITE (fwsb/e2e).
 *
 *   E2E_FIXTURES=1 DATABASE_URL=postgresql://…@127.0.0.1:…/… npm run e2e:fixtures
 *
 * WHAT IT IS FOR. The Playwright suite compares rendered pages with the JSON the
 * real API serves from a real database. Against an empty database every
 * populated-state assertion is skipped, and the demo seed (prisma/seed.ts) only
 * writes rows flagged as mock, which the boards correctly refuse to rank. These
 * rows are shaped exactly as the production pipeline writes them, so the
 * populated states run:
 *
 *   - registered members (app_users + community_profiles via its trigger);
 *   - two members with a VERIFIED linked Reddit account, and thirty external
 *     Reddit identities that belong to nobody here;
 *   - confirmed WSB banbets: won, lost, expired and still open, scored with the
 *     production formula (calculateBanbetScore), spread over today, this week,
 *     this month and older, so every ranking period has rows and the board has
 *     more than one page;
 *   - native YOLOPulse bets, won/lost/active, scored with calculateYoloScore;
 *   - an active weekly, an active monthly and a finalized past weekly
 *     championship with entries and qualifying bets;
 *   - Reddit posts and comments with ticker associations and sentiment
 *     (through the app's own saveSocialItems), plus legacy reddit_posts and
 *     ticker_mentions for the ticker overview and mentions endpoints;
 *   - 1-minute bars for the last two closed regular sessions, daily bars that
 *     continue them, and the latest quotes as the delayed-quote job stores them.
 *
 * DETERMINISTIC: fixed ids, fixed handles, values from a hash of a fixed seed.
 * Only the clock is not fixed — every timestamp is placed relative to "now" (the
 * minute the script runs), because "today", "this week" and an active
 * championship only exist relative to the present.
 *
 * NEVER IN PRODUCTION. fixtureGuard refuses unless E2E_FIXTURES=1, NODE_ENV is
 * not production and DATABASE_URL is on loopback. This file lives outside src/,
 * so it is not compiled into dist/ and is not in the runtime image
 * (.dockerignore excludes e2e/ from the build context too). It makes no network
 * call: every value is computed here.
 *
 * RE-RUNNABLE on the database it created: it deletes the rows it owns (fixed ids
 * and the `e2efx` prefixes) and writes them again. A database where the
 * community worker has since written ledger entries for these rows cannot be
 * reset that way (the XP ledger is append-only); recreate it instead.
 */
import type { Prisma } from "@prisma/client";

import { fixtureRefusals } from "./fixtureGuard.js";

const refusals = fixtureRefusals(process.env);
if (refusals.length > 0) {
  console.error(`Refusing to write E2E fixtures:\n${refusals.map((r) => `  - ${r}`).join("\n")}`);
  process.exit(2);
}

const { prisma, disconnectPrisma } = await import("../src/lib/prisma.js");
const { hashAuthor } = await import("../src/repositories/redditContent.repository.js");
const { saveSocialItems } = await import("../src/repositories/socialSnapshots.repository.js");
const { saveCandles } = await import("../src/services/market-data/candleCache.service.js");
const { rand } = await import("../src/services/market-data/marketData.util.js");
const { getUsMarketSessionStatus, latestRegularSessionOpen } = await import(
  "../src/services/market/usMarketCalendar.js"
);
const { calculateBanbetScore } = await import("../src/services/arena/banbetScore.service.js");
const { SCORE_VERSION } = await import("../src/services/arena/banbetScore.config.js");
const { calculateYoloScore } = await import("../src/services/arena/yoloScore.service.js");
const { yoloPeriodBounds } = await import("../src/services/arena/yoloPeriods.js");

type SocialPostItem = import("../src/services/social/socialData.types.js").SocialPostItem;
type CandleUpsert = import("../src/services/market-data/candleCache.service.js").CandleUpsert;

// ── Clock and helpers ───────────────────────────────────────────────────────

const NOW = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(ms);
const pad = (n: number) => String(n).padStart(2, "0");
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
/** A deterministic value in [0, 1) for a named draw. */
const draw = (name: string) => rand(`e2efx:${name}`);

/** A point inside [start, end), at fraction f of the way. */
function inside(start: Date | null, end: Date, f: number, fallbackStart: number): Date {
  const s = start ? start.getTime() : fallbackStart;
  return at(Math.floor(s + (end.getTime() - s) * f));
}

const TICKERS = ["GME", "NVDA", "TSLA", "AMD", "PLTR", "AAPL", "SPY", "MSFT"] as const;
const BASE_PRICE: Record<(typeof TICKERS)[number], number> = {
  GME: 24.5, NVDA: 141.2, TSLA: 252.8, AMD: 121.4, PLTR: 71.9, AAPL: 231.6, SPY: 589.3, MSFT: 431.7,
};
const ticker = (i: number) => TICKERS[i % TICKERS.length]!;

// ── Identities ──────────────────────────────────────────────────────────────

/** Registered members. Synthetic: `.invalid` mail, no password, no login. */
const MEMBERS = Array.from({ length: 8 }, (_, i) => ({
  id: `e2e00000-0000-4000-8000-0000000000${pad(i + 1)}`,
  email: `member${pad(i + 1)}@e2e.invalid`,
  displayName: `E2E Member ${pad(i + 1)}`,
}));
/** Members 1 and 2 have a verified Reddit account linked to a banbet handle. */
const LINKED = [
  { member: MEMBERS[0]!, handle: "e2e_linked_alpha" },
  { member: MEMBERS[1]!, handle: "e2e_linked_bravo" },
];
/** Reddit identities that belong to nobody registered here. */
const EXTERNAL = Array.from({ length: 30 }, (_, i) => `e2e_redditor_${pad(i + 1)}`);
const TRADERS = [...EXTERNAL, ...LINKED.map((l) => l.handle)];
const memberForHandle = new Map(LINKED.map((l) => [l.handle, l.member.id]));

const periods = {
  daily: yoloPeriodBounds("daily", NOW),
  weekly: yoloPeriodBounds("weekly", NOW),
  monthly: yoloPeriodBounds("monthly", NOW),
};

// ── Reset what this script owns ─────────────────────────────────────────────

async function reset(): Promise<void> {
  const memberIds = MEMBERS.map((m) => m.id);
  await prisma.$transaction([
    prisma.$executeRaw`DELETE FROM championship_entries WHERE user_id = ANY(${memberIds}::uuid[])`,
    prisma.$executeRaw`DELETE FROM championships WHERE rules LIKE 'E2E fixture%'`,
    prisma.$executeRaw`DELETE FROM yolo_bets WHERE user_id = ANY(${memberIds}::uuid[])`,
    prisma.$executeRaw`DELETE FROM wsb_banbets WHERE external_id LIKE 'e2efx%'`,
    prisma.$executeRaw`DELETE FROM reddit_accounts WHERE user_id = ANY(${memberIds}::uuid[])`,
    prisma.$executeRaw`DELETE FROM app_users WHERE id = ANY(${memberIds}::uuid[])`,
    prisma.$executeRaw`DELETE FROM ticker_mentions WHERE reddit_post_id LIKE 'e2efx%'`,
    prisma.$executeRaw`DELETE FROM reddit_posts WHERE reddit_post_id LIKE 'e2efx%'`,
  ]);
}

// ── Members and linked Reddit accounts ──────────────────────────────────────

async function writeMembers(): Promise<void> {
  for (const [i, m] of MEMBERS.entries()) {
    await prisma.appUsers.create({
      data: {
        id: m.id,
        email: m.email,
        emailNormalized: m.email,
        displayName: m.displayName,
        emailVerifiedAt: at(NOW.getTime() - (60 - i) * DAY),
        passwordHash: null,
        authProvider: "e2e_fixture",
        createdAt: at(NOW.getTime() - (60 - i) * DAY),
      },
    });
  }
  for (const { member, handle } of LINKED) {
    await prisma.redditAccounts.create({
      data: {
        userId: member.id,
        redditUsername: handle,
        redditUsernameNormalized: handle.toLowerCase(),
        verificationMethod: "inbound_dm_manual",
        verificationStatus: "verified",
        verifiedAt: at(NOW.getTime() - 30 * DAY),
      },
    });
  }
}

// ── WSB banbets ─────────────────────────────────────────────────────────────

type Banbet = Prisma.WsbBanbetsCreateManyInput;

function banbetsFor(t: number, handle: string): Banbet[] {
  const rows: Banbet[] = [];
  const resolvedCount = 3 + (t % 4);
  // Varied win rates, so sorting by win rate is a different order from score.
  const winRate = 0.3 + 0.55 * ((t * 7) % 10) / 9;
  for (let j = 0; j < resolvedCount; j += 1) {
    const symbol = ticker(t + j);
    const bull = (t + j) % 3 !== 0;
    const entry = round(BASE_PRICE[symbol] * (0.9 + 0.2 * draw(`bb-entry:${t}:${j}`)));
    const movePct = 2 + 16 * draw(`bb-move:${t}:${j}`);
    const target = round(entry * (bull ? 1 + movePct / 100 : 1 - movePct / 100));
    const won = draw(`bb-win:${t}:${j}`) < winRate;
    // Where it resolved: today, this week, this month, then further back.
    const resolvedAt =
      j === 0 && t % 3 === 0
        ? inside(periods.daily.start, NOW, 0.25 + 0.5 * draw(`bb-d:${t}`), NOW.getTime() - HOUR)
        : j <= 1
          ? inside(periods.weekly.start, NOW, 0.1 + 0.8 * draw(`bb-w:${t}:${j}`), NOW.getTime() - 3 * DAY)
          : j === 2
            ? inside(periods.monthly.start, NOW, 0.1 + 0.8 * draw(`bb-m:${t}`), NOW.getTime() - 10 * DAY)
            : at(NOW.getTime() - (35 + 9 * j + t) * DAY);
    const durationSeconds = won ? 3600 * (2 + Math.floor(70 * draw(`bb-dur:${t}:${j}`))) : 7 * 86_400;
    const createdAt = at(resolvedAt.getTime() - durationSeconds * 1000);
    const scored = calculateBanbetScore({
      entryPrice: entry,
      targetPrice: target,
      outcome: won ? "won" : "lost",
      durationSeconds,
    });
    const latest = j === 0;
    rows.push({
      externalId: `e2efx_bb_${t}_${j}`,
      usernameHash: hashAuthor(handle),
      displayUsername: handle,
      appUserId: memberForHandle.get(handle) ?? null,
      ticker: symbol,
      operator: bull ? "gte" : "lte",
      targetPrice: target,
      side: bull ? "bull" : "bear",
      status: won ? "won" : "lost",
      resultPct: won ? round(movePct, 4) : null,
      sourceUrl: `https://www.reddit.com/r/wallstreetbets/comments/e2efxpost/_/e2efx${t}x${j}/`,
      subreddit: "wallstreetbets",
      createdAt,
      expiresAt: at(createdAt.getTime() + 7 * DAY),
      resolvedAt,
      provider: "arctic_shift",
      source: "e2e_fixture",
      isMock: false,
      redditCommentId: `e2efx_c_${t}_${j}`,
      redditPostId: "e2efxpost",
      botReplyCommentId: `e2efx_r_${t}_${j}`,
      confirmation: "confirmed",
      outcomeCommentId: `e2efx_o_${t}_${j}`,
      durationSeconds,
      durationPrecision: won ? "hour" : "day",
      reportedMovePct: round(movePct, 1),
      entryPrice: entry,
      targetMove: round(movePct, 4),
      scoreDelta: scored?.score ?? null,
      magnitudeFactor: scored?.magnitudeFactor ?? null,
      speedFactor: scored?.speedFactor ?? null,
      scoringVersion: String(SCORE_VERSION),
      // The bot's official tally is the user's WHOLE record, larger than what
      // was captured here. Stored on the newest outcome only, as the bot does.
      ...(latest
        ? {
            botReportedWins: 4 + t,
            botReportedLosses: 2 + (t % 5),
            botReportedWinRate: round(((4 + t) / (6 + t + (t % 5))) * 100, 1),
            botRecordUpdatedAt: resolvedAt,
            botRecordSourceCommentId: `e2efx_o_${t}_${j}`,
          }
        : {}),
    });
  }
  // Still open, and one that expired without a verdict (scores nothing).
  if (t % 5 === 0) {
    const symbol = ticker(t + 3);
    const entry = round(BASE_PRICE[symbol] * 1.01);
    rows.push({
      externalId: `e2efx_bb_${t}_open`,
      usernameHash: hashAuthor(handle),
      displayUsername: handle,
      appUserId: memberForHandle.get(handle) ?? null,
      ticker: symbol, operator: "gte", targetPrice: round(entry * 1.08), side: "bull", status: "open",
      sourceUrl: `https://www.reddit.com/r/wallstreetbets/comments/e2efxpost/_/e2efx${t}open/`,
      subreddit: "wallstreetbets", createdAt: at(NOW.getTime() - DAY), expiresAt: at(NOW.getTime() + 6 * DAY),
      provider: "arctic_shift", source: "e2e_fixture", isMock: false,
      redditCommentId: `e2efx_c_${t}_open`, redditPostId: "e2efxpost", botReplyCommentId: `e2efx_r_${t}_open`,
      confirmation: "confirmed", entryPrice: entry,
    });
  }
  if (t % 7 === 0) {
    const symbol = ticker(t + 5);
    const expiredAt = at(NOW.getTime() - 4 * DAY);
    rows.push({
      externalId: `e2efx_bb_${t}_expired`,
      usernameHash: hashAuthor(handle),
      displayUsername: handle,
      appUserId: memberForHandle.get(handle) ?? null,
      ticker: symbol, operator: "lte", targetPrice: round(BASE_PRICE[symbol] * 0.9), side: "bear",
      status: "expired",
      sourceUrl: `https://www.reddit.com/r/wallstreetbets/comments/e2efxpost/_/e2efx${t}exp/`,
      subreddit: "wallstreetbets", createdAt: at(expiredAt.getTime() - 7 * DAY), expiresAt: expiredAt,
      resolvedAt: expiredAt, provider: "arctic_shift", source: "e2e_fixture", isMock: false,
      redditCommentId: `e2efx_c_${t}_exp`, redditPostId: "e2efxpost", botReplyCommentId: `e2efx_r_${t}_exp`,
      confirmation: "confirmed", entryPrice: round(BASE_PRICE[symbol]),
    });
  }
  return rows;
}

async function writeBanbets(): Promise<number> {
  const rows = TRADERS.flatMap((handle, t) => banbetsFor(t, handle));
  await prisma.wsbBanbets.createMany({ data: rows });
  return rows.length;
}

// ── Native YOLOPulse bets and championships ─────────────────────────────────

type YoloBet = Prisma.YoloBetsCreateManyInput;

function yoloBet(name: string, userId: string, symbol: (typeof TICKERS)[number], createdAt: Date,
  horizonMs: number, resolveAfterMs: number | null): YoloBet {
  const entry = round(BASE_PRICE[symbol] * (0.92 + 0.16 * draw(`yb-entry:${name}`)));
  const up = draw(`yb-dir:${name}`) < 0.6;
  const movePct = 2 + 10 * draw(`yb-move:${name}`);
  const target = round(entry * (up ? 1 + movePct / 100 : 1 - movePct / 100));
  const expiresAt = at(createdAt.getTime() + horizonMs);
  const volatility = round(0.35 + 0.5 * draw(`yb-vol:${name}`), 4);
  const resolvedAt = resolveAfterMs === null ? null : at(createdAt.getTime() + resolveAfterMs);
  const settled = resolvedAt !== null && resolvedAt.getTime() <= NOW.getTime();
  const won = settled && draw(`yb-win:${name}`) < 0.55;
  const score = settled
    ? calculateYoloScore({
        entryPrice: entry, targetPrice: target, createdAt, expiresAt,
        volatilityAtEntry: volatility, outcome: won ? "won" : "lost",
      })
    : null;
  if (settled && (!score || !score.scorable)) throw new Error(`fixture bet ${name} is not scorable`);
  const s = score && score.scorable ? score : null;
  return {
    userId, ticker: symbol, direction: up ? "up" : "down",
    entryPrice: entry, entryTimestamp: createdAt, marketDataTimestamp: at(createdAt.getTime() - MIN),
    targetPrice: target, expiresAt,
    status: settled ? (won ? "won" : "lost") : "active",
    resolvedAt: settled ? resolvedAt : null,
    resultPrice: settled ? (won ? target : round(entry * (up ? 0.99 : 1.01))) : null,
    volatilityAtEntry: volatility,
    targetMove: s?.targetMove ?? null, expectedMove: s?.expectedMove ?? null, difficulty: s?.difficulty ?? null,
    rawScore: s?.rawScore ?? null, scoreDelta: s?.scoreDelta ?? null, scoringVersion: s?.scoringVersion ?? null,
    createdAt, updatedAt: settled ? resolvedAt! : createdAt,
  };
}

/** Bets placed outside any championship, spread over every period. */
function freeBets(): YoloBet[] {
  const rows: YoloBet[] = [];
  for (const [u, m] of MEMBERS.entries()) {
    for (let j = 0; j < 6; j += 1) {
      const name = `free:${u}:${j}`;
      const resolveAt =
        j === 0
          ? inside(periods.daily.start, NOW, 0.3 + 0.4 * draw(`fd:${u}`), NOW.getTime() - HOUR)
          : j === 1
            ? inside(periods.weekly.start, NOW, 0.2 + 0.6 * draw(`fw:${u}`), NOW.getTime() - 3 * DAY)
            : j === 2
              ? inside(periods.monthly.start, NOW, 0.2 + 0.6 * draw(`fm:${u}`), NOW.getTime() - 10 * DAY)
              : at(NOW.getTime() - (40 + 11 * j + u) * DAY);
      // Two hours before resolution, with a horizon no championship accepts
      // (over 7 days), so free bets never leak into championship standings.
      const created = at(resolveAt.getTime() - 2 * HOUR);
      rows.push(yoloBet(name, m.id, ticker(u + j), created, 9 * DAY, 2 * HOUR));
    }
    // Still open.
    rows.push(yoloBet(`open:${u}`, m.id, ticker(u + 2), at(NOW.getTime() - 3 * HOUR), 9 * DAY, null));
  }
  return rows;
}

interface Championship {
  kind: "weekly" | "monthly";
  startsAt: Date;
  endsAt: Date;
  members: typeof MEMBERS;
  finalize: boolean;
}

function championshipsPlan(): Championship[] {
  const hour = (ms: number) => at(Math.floor(ms / HOUR) * HOUR);
  const weeklyStart = hour(NOW.getTime() - 3 * DAY);
  const monthlyStart = hour(NOW.getTime() - 12 * DAY);
  const pastStart = hour(NOW.getTime() - 16 * DAY);
  return [
    { kind: "weekly", startsAt: weeklyStart, endsAt: at(weeklyStart.getTime() + 7 * DAY), members: MEMBERS.slice(0, 6), finalize: false },
    { kind: "monthly", startsAt: monthlyStart, endsAt: at(monthlyStart.getTime() + 30 * DAY), members: MEMBERS, finalize: false },
    { kind: "weekly", startsAt: pastStart, endsAt: at(pastStart.getTime() + 7 * DAY), members: MEMBERS.slice(0, 5), finalize: true },
  ];
}

async function writeChampionships(): Promise<{ championships: number; entries: number; bets: number }> {
  let entries = 0;
  let bets = 0;
  const plan = championshipsPlan();
  for (const [c, champ] of plan.entries()) {
    const pool = champ.kind === "monthly" ? 250_000 : 100_000;
    const second = Math.floor(pool * 0.25);
    const third = Math.floor(pool * 0.15);
    const [row] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO championships (kind, starts_at, ends_at, cutoff, min_seconds, max_seconds, minimum_age,
        countries, tickers, rules, pool, first_prize, second_prize, third_prize, approved, funded, published)
      VALUES (${champ.kind}, ${champ.startsAt}, ${champ.endsAt}, ${champ.endsAt}, 3600, ${7 * 86_400}, 18,
        ${["US", "CA", "GB", "DE", "CO"]}, ${[...TICKERS]},
        ${"E2E fixture championship. Synthetic data for browser tests: not a real contest, no prize is paid."},
        ${pool}, ${pool - second - third}, ${second}, ${third}, true, true, true)
      RETURNING id::text`;
    for (const [u, m] of champ.members.entries()) {
      const acceptedAt = at(champ.startsAt.getTime() + 30 * MIN + u * MIN);
      await prisma.championshipEntries.create({
        data: { championshipId: row!.id, userId: m.id, acceptedAt, country: "US" },
      });
      entries += 1;
      const rows: YoloBet[] = [];
      for (let k = 0; k < 4; k += 1) {
        const created = at(acceptedAt.getTime() + (k + 1) * 5 * HOUR);
        rows.push(yoloBet(`champ:${c}:${u}:${k}`, m.id, ticker(u + k + c), created, DAY, 20 * HOUR));
      }
      await prisma.yoloBets.createMany({ data: rows });
      bets += rows.length;
    }
    if (champ.finalize) {
      await prisma.$executeRaw`UPDATE championships SET finalized = true WHERE id = ${row!.id}::uuid`;
    }
  }
  return { championships: plan.length, entries, bets };
}

// ── Reddit content and sentiment ────────────────────────────────────────────

const STANCES = ["bullish", "bearish", "neutral"] as const;
/** Today's New York date as WSB titles it ("December 30, 2026"). */
const DAILY_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "long", day: "numeric", year: "numeric",
}).format(NOW);
const SENTIMENTS = ["positive", "neutral", "negative"] as const;

function socialItems(): SocialPostItem[] {
  const posts = Array.from({ length: 60 }, (_, i): SocialPostItem => {
    const symbol = ticker(i);
    const daily = i === 0;
    return {
      id: `e2ep${i}`,
      provider: "arctic_shift",
      source: "arctic_shift",
      subreddit: "wallstreetbets",
      type: "post",
      title: daily
        ? `Daily Discussion Thread for ${DAILY_DATE}`
        : `${symbol} ${["calls printing", "puts loaded", "DD: why it moons", "earnings play"][i % 4]} #${i}`,
      text: `Synthetic E2E post about $${symbol}. Not real data.`,
      url: `https://www.reddit.com/r/wallstreetbets/comments/e2ep${i}/`,
      authorHash: hashAuthor(`e2e_author_${i % 17}`),
      score: 10 + i * 7,
      numComments: 5 + i,
      createdAt: at(NOW.getTime() - (i * 47 * MIN + 5 * MIN)).toISOString(),
      tickers: [symbol],
      sentiment: SENTIMENTS[i % 3]!,
      stance: STANCES[i % 3]!,
      confidence: 0.6,
      isScreenshot: false,
      redditId: `t3_e2ep${i}`,
      ...(daily ? { flair: "Daily Discussion" } : {}),
    } as SocialPostItem;
  });
  const comments = Array.from({ length: 600 }, (_, i): SocialPostItem => {
    const symbol = ticker(i * 3);
    return {
      id: `e2ec${i}`,
      provider: "arctic_shift",
      source: "arctic_shift",
      subreddit: "wallstreetbets",
      type: "comment",
      text: `$${symbol} ${["to the moon", "is cooked", "holding", "bought more"][i % 4]} (synthetic ${i})`,
      url: `https://www.reddit.com/r/wallstreetbets/comments/e2ep0/_/e2ec${i}/`,
      authorHash: hashAuthor(`e2e_author_${i % 41}`),
      score: i % 40,
      createdAt: at(NOW.getTime() - (i * 2 * MIN + MIN)).toISOString(),
      tickers: [symbol],
      sentiment: SENTIMENTS[i % 3]!,
      stance: STANCES[(i + 1) % 3]!,
      confidence: 0.5,
      isScreenshot: false,
      redditId: `t1_e2ec${i}`,
      postExternalId: "e2ep0",
    } as SocialPostItem;
  });
  return [...posts, ...comments];
}

/** The legacy tables the ticker overview and mentions endpoints read. */
async function writeLegacyMentions(): Promise<number> {
  let n = 0;
  for (let i = 0; i < 18; i += 1) {
    const symbol = ticker(i % 3); // GME, NVDA, TSLA
    const id = `e2efx_rp_${i}`;
    const created = at(NOW.getTime() - (i * 3 + 1) * HOUR);
    await prisma.redditPosts.create({
      data: {
        redditPostId: id,
        subreddit: "wallstreetbets",
        title: `${symbol} synthetic thread #${i}`,
        bodyExcerpt: i % 4 === 0 ? null : `Synthetic E2E body about $${symbol}.`,
        authorHash: hashAuthor(`e2e_author_${i}`),
        score: 5 + i * 3,
        numComments: i,
        permalink: i % 5 === 0 ? null : `/r/wallstreetbets/comments/${id}/`,
        redditCreatedAt: created,
        source: "arctic_shift",
        // As ingestion stores it (redditContent.repository): the provenance
        // the content display policy is applied to.
        sources: ["arctic_shift"],
        fetchedAt: created,
      },
    });
    await prisma.tickerMentions.create({
      data: { ticker: symbol, redditPostId: id, narrativeType: i % 2 ? "momentum" : null, createdAt: created },
    });
    n += 1;
  }
  return n;
}

// ── Market data ─────────────────────────────────────────────────────────────

/** The last two regular sessions that have CLOSED by now. */
function closedSessions(): { open: Date; close: Date }[] {
  const out: { open: Date; close: Date }[] = [];
  let probe = NOW;
  while (out.length < 2) {
    const open = latestRegularSessionOpen(probe);
    if (!open) throw new Error("no regular session found");
    const close = new Date(getUsMarketSessionStatus(open).sessionClose!);
    if (close.getTime() <= NOW.getTime()) out.push({ open, close });
    probe = at(open.getTime() - 1);
  }
  return out.reverse();
}

/** One deterministic 1-minute walk per symbol and session. */
function minuteBars(symbol: (typeof TICKERS)[number], open: Date, close: Date, start: number): CandleUpsert[] {
  const bars: CandleUpsert[] = [];
  let price = start;
  for (let t = open.getTime(), k = 0; t < close.getTime(); t += MIN, k += 1) {
    const step = (draw(`bar:${symbol}:${t}`) - 0.5) * price * 0.002;
    const o = price;
    const c = Math.max(0.5, price + step);
    bars.push({
      ticker: symbol, interval: "1m", timestamp: at(t),
      open: round(o, 4), high: round(Math.max(o, c) * 1.0005, 4), low: round(Math.min(o, c) * 0.9995, 4),
      close: round(c, 4), volume: 1_000 + Math.floor(9_000 * draw(`vol:${symbol}:${k}`)), provider: "databento",
    });
    price = c;
  }
  return bars;
}

async function writeMarketData(): Promise<{ minuteBars: number; dailyBars: number; quotes: number }> {
  const [previous, last] = closedSessions();
  let minuteCount = 0;
  const lastClose = new Map<string, number>();
  const previousClose = new Map<string, number>();
  const daily: CandleUpsert[] = [];
  const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  /** A daily bar for a session, aggregated from its own minute bars. */
  const dayOf = (symbol: string, open: Date, bars: CandleUpsert[]): CandleUpsert => ({
    ticker: symbol, interval: "1d", timestamp: utcDay(open),
    open: bars[0]!.open, close: bars.at(-1)!.close,
    high: Math.max(...bars.map((b) => b.high!)), low: Math.min(...bars.map((b) => b.low!)),
    volume: bars.reduce((sum, b) => sum + b.volume!, 0), provider: "databento",
  });
  for (const symbol of TICKERS) {
    const prevBars = minuteBars(symbol, previous!.open, previous!.close, BASE_PRICE[symbol]);
    const prevLast = prevBars.at(-1)!.close!;
    const lastBars = minuteBars(symbol, last!.open, last!.close, prevLast);
    await saveCandles(prevBars);
    await saveCandles(lastBars);
    minuteCount += prevBars.length + lastBars.length;
    previousClose.set(symbol, prevLast);
    lastClose.set(symbol, lastBars.at(-1)!.close!);
    daily.push(dayOf(symbol, previous!.open, prevBars), dayOf(symbol, last!.open, lastBars));

    // 60 earlier sessions, walked backwards from the first minute bar so the
    // daily chart is continuous with the intraday one.
    let next = prevBars[0]!.open!;
    let probe = at(previous!.open.getTime() - 1);
    for (let d = 0; d < 60; d += 1) {
      const open = latestRegularSessionOpen(probe)!;
      const c = next * (1 + (draw(`d:${symbol}:${d}`) - 0.5) * 0.03);
      const o = c * (1 + (draw(`do:${symbol}:${d}`) - 0.5) * 0.02);
      daily.push({
        ticker: symbol, interval: "1d", timestamp: utcDay(open),
        open: round(o, 4), high: round(Math.max(o, c) * 1.006, 4), low: round(Math.min(o, c) * 0.994, 4),
        close: round(c, 4), volume: 1_000_000 + Math.floor(5_000_000 * draw(`dv:${symbol}:${d}`)), provider: "databento",
      });
      next = o;
      probe = at(open.getTime() - 1);
    }
  }
  await saveCandles(daily);

  // The latest quote as the delayed-quote job stores it after the close: the
  // last regular 1-minute bar (its start is 15:59 ET), against the previous
  // session's last regular bar.
  const observedAt = at(last!.close.getTime() - MIN);
  for (const symbol of TICKERS) {
    const price = lastClose.get(symbol)!;
    const prev = previousClose.get(symbol)!;
    const values = {
      price, change: round(price - prev, 4), changePct: round(((price - prev) / prev) * 100, 4),
      volume: 2_000_000 + Math.floor(3_000_000 * draw(`qv:${symbol}`)),
      session: "regular", provider: "databento", source: "EQUS.MINI", displayMode: "delayed",
      delayMinutes: 0, isMock: false, isDelayed: true, observedAt, updatedAt: NOW,
    };
    await prisma.marketQuotesLatest.upsert({ where: { symbol }, create: { symbol, ...values }, update: values });
  }
  return { minuteBars: minuteCount, dailyBars: daily.length, quotes: TICKERS.length };
}

// ── Run ─────────────────────────────────────────────────────────────────────

try {
  await reset();
  await writeMembers();
  const banbets = await writeBanbets();
  const free = freeBets();
  await prisma.yoloBets.createMany({ data: free });
  const champ = await writeChampionships();
  const social = await saveSocialItems(socialItems());
  const legacy = await writeLegacyMentions();
  const market = await writeMarketData();
  console.log(
    JSON.stringify({
      anchor: NOW.toISOString(),
      members: MEMBERS.length,
      linkedRedditAccounts: LINKED.length,
      externalRedditIdentities: EXTERNAL.length,
      banbets,
      nativeBets: free.length + champ.bets,
      championships: champ.championships,
      championshipEntries: champ.entries,
      social,
      legacyMentions: legacy,
      ...market,
    }),
  );
} catch (error) {
  // The last lines of a Prisma error name the constraint; nothing here is secret.
  const message = error instanceof Error ? error.message : String(error);
  console.error(`E2E fixtures failed: ${message.split("\n").slice(-3).join(" ")}`);
  process.exitCode = 1;
} finally {
  await disconnectPrisma();
}
