import test from "node:test";
import assert from "node:assert/strict";
import { day, level, evaluate, performance, eligible, rules, type Bet } from "../rules.js";
import { clean } from "../routes.js";
import { eligibility } from "../profiles.js";

function win(i: number): Bet {
  const at = new Date(1700000000000 + i * day);
  return {
    id: String(i),
    at,
    ticker: "ABC",
    quote: at,
    expires: new Date(+at + 3600000),
    resolved: new Date(+at + 10000),
    entry: 100,
    target: 110,
    result: 111,
    difficulty: 2,
    points: 200,
    version: "v1",
    status: "won",
    direction: "up",
    coordinated: false,
  };
}
test("levels, interpolation and max", () => {
  rules.levels.forEach(([xp], i) => assert.equal(level(xp).number, i + 1));
  assert.equal(level(500).progress, 50);
  assert.equal(level(90000).next, null);
  assert.equal(level(90000).progress, 100);
});
test("overlapping, trivial, contradictory and coordinated bets do not farm XP", () => {
  const b = win(0);
  for (const invalid of [
    { entry: 0 },
    { target: 100.1 },
    { coordinated: true },
    { points: 0 },
    { result: 100 },
    { difficulty: 0.01 },
    { expires: b.at },
  ])
    assert.equal(eligible({ ...b, ...invalid }), false);
  const { stats, awards } = evaluate([b, b, { ...b, direction: "down", target: 90, result: 89 }], []);
  assert.equal(stats.count, 1);
  assert.equal(
    awards.reduce((a, b) => a + b.amount, 0),
    150,
  );
});
test("pending entries reserve overlap and daily capacity without earning XP", () => {
  const pending = { ...win(0), status: "active", points: 0 };
  const later = { ...win(0), id: "later", direction: "down", target: 90, result: 89 };
  assert.equal(evaluate([later, pending], []).awards.length, 0);
  const reserved = Array.from({ length: rules.daily }, (_, n) => ({
    ...pending,
    id: String(n),
    ticker: "FIX" + n,
  }));
  const result = evaluate([later, ...reserved], []);
  assert.equal(result.stats.count, 0);
  assert.equal(result.awards.length, 0);
  assert.equal(evaluate([later, ...reserved.slice(1)], []).stats.count, 1);
});
test("a late loss cannot undo an earned streak and interrupts the market-time expression", () => {
  const wins = [win(0), win(2), win(3)];
  const b = win(1);
  const loss = { ...b, status: "lost", result: 95, points: -20, resolved: b.expires, confirmed: win(4).at };
  const after = evaluate([...wins, loss], []);
  assert.deepEqual(after.awards, evaluate(wins, []).awards);
  assert.equal(after.stats.streak, -1);
  assert.equal(performance(after.stats, +loss.confirmed).state, "NEUTRAL");
});
test("streak milestones and mutually exclusive podium bonuses", () => {
  const bets = Array.from({ length: 10 }, (_, i) => win(i));
  const { stats, awards, badges } = evaluate(bets, [
    { kind: "weekly", rank: 1, id: "w", at: new Date() },
    { kind: "monthly", rank: 1, id: "m", at: new Date() },
  ]);
  assert.equal(
    awards.reduce((a, b) => a + b.amount, 0),
    5500,
  );
  assert.ok(badges.has("On Fire") && badges.has("Repeat Champion"));
  assert.equal(performance(stats).state, "CHAMPION");
  assert.equal(performance(stats, Date.now() + 8 * day).state, "NEUTRAL");
});
test("rolling expressions leave permanent level unchanged", () => {
  const bets = [win(0), win(1), win(2)];
  const { stats } = evaluate(bets, []);
  assert.equal(performance(stats, +bets[2].expires).state, "HOT");
  const lost = evaluate(
    bets.map((b) => ({ ...b, status: "lost", points: -10, result: 95, resolved: b.expires })),
    [],
  );
  assert.equal(performance(lost.stats, +bets[2].expires).state, "DOWN_BAD");
  assert.equal(lost.awards.length, 0);
});
test("level alone cannot unlock lounge", () => {
  const p = {
    xp: 20000,
    verified: true,
    blocked: false,
    suspended: false,
    created_at: new Date(0),
    stats: { count: 30, wins: 20, recent: [{ time: Date.now(), points: 1, won: true }] },
  } as Parameters<typeof eligibility>[0];
  assert.equal(eligibility(p).qualified, true);
  for (const patch of [
    { verified: false },
    { suspended: true },
    { blocked: true },
    { stats: {} },
    { xp: 19999 },
    { created_at: new Date() },
  ])
    assert.equal(eligibility({ ...p, ...patch }).qualified, false);
});
test("plain text chat limits", () => {
  for (const s of ["<script>", "https://x.com", "spam.example", "x".repeat(501), "\u200b"])
    assert.equal(clean(s), "");
  assert.equal(clean("  hello   world "), "hello world");
});
