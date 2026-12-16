import { YOLO_SCORE_CONFIG } from "../services/arena/yoloScore.config.js";
export const rules = {
  version: "launch-2",
  levels: [
    [0, "Newbie", "#a1a1aa", "Rookie"],
    [250, "Paper Hands", "#cbd5e1", "Rookie"],
    [750, "Ape", "#df9157", "DeGen"],
    [1500, "Degenerate", "#fbbf24", "DeGen"],
    [3000, "Diamond Hands", "#22d3ee", "Diamond"],
    [6000, "Market Hunter", "#91ff00", "Diamond"],
    [10000, "Whale", "#60a5fa", "Elite"],
    [20000, "YOLO Elite", "#c084fc", "Elite"],
    [35000, "YOLO Master", "#facc15", "Legend"],
    [60000, "YOLO Legend", "#fb923c", "Legend"],
  ] as const,
  first: 50,
  win: 100,
  streaks: [
    { count: 3, reward: 150, name: "On a Roll" },
    { count: 5, reward: 300, name: "Diamond Streak" },
    { count: 10, reward: 0, name: "On Fire" },
  ],
  placements: { weekly: [1000, 600, 400, 250], monthly: [3000, 1800, 1200, 750] },
  movement: 0.01,
  minDifficulty: 0.5,
  minMinutes: 60,
  daily: 5,
  cohort: 5,
  hard: 2,
  sniperCount: 30,
  sniperRate: 0.7,
  repeat: 2,
  recent: 10,
  days: 30,
  hot: 3,
  cold: 3,
  celebration: 7,
  lounge: { level: 8, decisions: 30, rate: 0.55, age: 30, minimumActive: 10 },
  milestones: [8, 10],
  cosmetics: { weekly: "Weekly Champion", monthly: "Monthly Champion" },
};
export const day = 86400000;
export function level(xp: number) {
  const index = Math.max(0, rules.levels.filter(([min]) => min <= xp).length - 1);
  const [min, name, color, tier] = rules.levels[index];
  const next = rules.levels[index + 1]?.[0] ?? null;
  return {
    xp,
    number: index + 1,
    name,
    color,
    tier,
    min,
    next,
    progress: next === null ? 100 : Math.max(0, Math.min(100, ((xp - min) * 100) / (next - min))),
  };
}
export type Bet = {
  id: string;
  ticker: string;
  entry: number;
  target: number;
  difficulty: number;
  points: number;
  at: Date;
  expires: Date;
  quote: Date;
  resolved: Date;
  confirmed?: Date;
  status: string;
  result: number;
  version: string;
  direction: string;
  coordinated: boolean;
};
export type Finish = { id: string; kind: "weekly" | "monthly"; rank: number; at: Date };
export type Stats = {
  wins: number;
  count: number;
  best: number;
  streak: number;
  weekly: number;
  monthly: number;
  champion: number;
  recent: { time: number; points: number; won: boolean }[];
};
export type Award = {
  source: string;
  kind: string;
  amount: number;
  bet: string | null;
  tournament: string | null;
};
function validEntry(b: Bet) {
  const duration = +b.expires - +b.at;
  const up = b.target > b.entry;
  return (
    !b.coordinated &&
    !!b.version &&
    [b.entry, b.target, b.difficulty].every(Number.isFinite) &&
    b.entry > 0 &&
    b.target > 0 &&
    b.direction === (up ? "up" : "down") &&
    b.difficulty >= rules.minDifficulty &&
    Math.abs(b.target - b.entry) / b.entry >=
      Math.max(rules.movement, YOLO_SCORE_CONFIG.minTargetMovePercent / 100) &&
    b.quote != null &&
    +b.at >= +b.quote &&
    +b.at - +b.quote <= YOLO_SCORE_CONFIG.maxEntryPriceAgeMinutes * 60000 &&
    duration >= Math.max(rules.minMinutes, YOLO_SCORE_CONFIG.minDeadlineMinutes) * 60000 &&
    duration <= YOLO_SCORE_CONFIG.maxDeadlineMinutes * 60000
  );
}
export function eligible(b: Bet) {
  const up = b.target > b.entry;
  return (
    validEntry(b) &&
    Number.isFinite(b.result) &&
    b.result > 0 &&
    Number.isFinite(b.points) &&
    b.resolved != null &&
    b.resolved >= b.at &&
    b.resolved <= b.expires &&
    (b.status === "won"
      ? b.points > 0 && (up ? b.result >= b.target : b.result <= b.target)
      : b.status === "lost" &&
        b.points < 0 &&
        (up ? b.result < b.target : b.result > b.target) &&
        +b.resolved === +b.expires)
  );
}
export function evaluate(bets: Bet[], finishes: Finish[]) {
  const awards: Award[] = [],
    badges = new Map<string, string>();
  const unlock = (name: string, source: string) => {
    if (!badges.has(name)) badges.set(name, source);
  };
  const stats: Stats = {
    wins: 0,
    count: 0,
    streak: 0,
    best: 0,
    weekly: 0,
    monthly: 0,
    champion: 0,
    recent: [],
  };
  const busy = new Map<string, number>(),
    days = new Map<string, number>();
  // Reserve slots in immutable entry order, before looking at outcomes. Otherwise
  // opposite bets can collect the early win before the losing leg even settles.
  const valid = [...bets]
    .sort((a, b) => +a.at - +b.at || a.id.localeCompare(b.id))
    .filter((b) => {
      if (!validEntry(b) || !["active", "won", "lost"].includes(b.status)) return false;
      const date = b.at.toISOString().slice(0, 10);
      if ((busy.get(b.ticker) ?? 0) > +b.at || (days.get(date) ?? 0) >= rules.daily) return false;
      busy.set(b.ticker, +b.expires);
      days.set(date, (days.get(date) ?? 0) + 1);
      return eligible(b);
    })
    // Missing candles may arrive late. Append newly confirmed results to reward
    // streaks without splicing a loss into a streak that already earned XP.
    .sort((a, b) => +(a.confirmed ?? a.resolved) - +(b.confirmed ?? b.resolved) || a.id.localeCompare(b.id));
  for (const b of valid) {
    const won = b.status === "won";
    stats.count++;
    stats.recent.push({ time: +b.resolved, points: b.points, won });
    stats.streak = won ? Math.max(0, stats.streak) + 1 : Math.min(0, stats.streak) - 1;
    if (!won) continue;
    stats.wins++;
    stats.best = Math.max(stats.best, stats.streak);
    const give = (kind: string, amount: number) =>
      awards.push({ source: b.id + "/" + kind, kind, amount, bet: b.id, tournament: null });
    give("Prediction won", rules.win);
    if (stats.wins === 1) {
      give("First win", rules.first);
      unlock("First Blood", b.id);
    }
    for (const s of rules.streaks)
      if (stats.streak === s.count) {
        unlock(s.name, b.id);
        if (s.reward) give(s.name, s.reward);
      }
    if (b.difficulty >= rules.hard) unlock(b.direction === "up" ? "To The Moon" : "The Big Short", b.id);
    if (stats.count >= rules.sniperCount && stats.wins / stats.count >= rules.sniperRate)
      unlock("Market Sniper", b.id);
  }
  stats.recent = stats.recent.sort((a, b) => a.time - b.time).slice(-rules.recent);
  for (const c of finishes) {
    if (!c.rank || c.rank > 10) continue;
    awards.push({
      source: c.id + "/placement",
      kind: c.kind + " #" + c.rank,
      amount: rules.placements[c.kind][Math.min(4, c.rank) - 1],
      tournament: c.id,
      bet: null,
    });
    if (c.rank === 1) {
      stats[c.kind]++;
      stats.champion = Math.max(stats.champion, +c.at);
      unlock(rules.cosmetics[c.kind], c.id);
      if (stats.weekly + stats.monthly >= rules.repeat) unlock("Repeat Champion", c.id);
    }
  }
  return { awards, badges, stats };
}
export function performance(stats: Partial<Stats>, now = Date.now()) {
  const recent = (stats.recent ?? []).filter((r) => r.time >= now - rules.days * day);
  const points = recent.reduce((a, b) => a + b.points, 0);
  // Expression follows actual market-time results, independently of reward order.
  let streak = 0;
  for (const result of recent) {
    streak = result.won ? Math.max(streak, 0) + 1 : Math.min(streak, 0) - 1;
  }
  const state =
    stats.champion && now - stats.champion < rules.celebration * day
      ? "CHAMPION"
      : streak >= rules.hot && points > 0
        ? "HOT"
        : streak <= -rules.cold && points < 0
          ? "DOWN_BAD"
          : "NEUTRAL";
  return { state, points };
}
