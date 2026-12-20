import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { getUsMarketSessionStatus, latestRegularSessionOpen } from "../market/usMarketCalendar.js";
import { regularChangePct } from "../market-data/marketData.util.js";

const minute = 60_000;

// Stored Databento OHLCV-1m timestamps identify the START of a bar.
// A random intraday print from the same day is not a closing price.
export function tapeSession(now: Date, delay = env.MARKET_DATA_DELAY_MINUTES) {
  const open = latestRegularSessionOpen(now);
  if (!open) return null;
  const session = getUsMarketSessionStatus(open);
  const closed = !getUsMarketSessionStatus(now).isRegularSessionOpen;
  const previous = latestRegularSessionOpen(new Date(+open - 1));
  const previousEnd = previous && getUsMarketSessionStatus(previous).sessionClose;
  if (!session.sessionClose || !previousEnd) return null;
  const close = Date.parse(session.sessionClose);
  const cutoff = Math.min(close, +now - delay * minute);
  return { start: closed ? close - minute : +open, cutoff, closed,
    previous: Date.parse(previousEnd) - minute, delay, now: +now };
}

type Bar = { observedAt: Date | null; price: unknown; provider: string | null; delayMinutes: number | null };

export function tapePrice(session: NonNullable<ReturnType<typeof tapeSession>>, bars: Bar[]) {
  const valid = bars.filter(b => b.observedAt && Number(b.price) > 0 && Number.isFinite(Number(b.price)) &&
    +b.observedAt + (1 + Math.max(session.delay, b.delayMinutes ?? 0)) * minute <= session.now);
  const current = valid.find(b => +b.observedAt! >= session.start && +b.observedAt! + minute <= session.cutoff);
  if (!current) return null;
  const prior = valid.find(b => +b.observedAt! === session.previous && b.provider === current.provider);
  return {
    price: Number(current.price),
    observedAt: current.observedAt!.toISOString(),
    isLastRegularClose: session.closed,
    delayMinutes: Math.max(session.delay, current.delayMinutes ?? 0),
    changePct: regularChangePct(Number(current.price), prior ? Number(prior.price) : null),
  };
}

export async function readTapePrices(symbols: string[], now: Date) {
  const session = tapeSession(now);
  if (!session || !symbols.length) return new Map<string, ReturnType<typeof tapePrice>>();
  const bars = await prisma.marketQuoteSnapshots.findMany({
    where: {
      symbol: { in: symbols }, isMock: false, provider: "databento", session: "regular",
      OR: [{ observedAt: new Date(session.previous) },
        { observedAt: { gte: new Date(session.start), lte: new Date(session.cutoff - minute) } }],
    },
    select: { symbol: true, observedAt: true, price: true, provider: true, delayMinutes: true },
    orderBy: [{ observedAt: "desc" }, { createdAt: "desc" }],
  });
  const grouped = new Map<string, Bar[]>();
  for (const bar of bars) {
    if (!grouped.has(bar.symbol)) grouped.set(bar.symbol, []);
    grouped.get(bar.symbol)!.push(bar);
  }
  return new Map(symbols.map(symbol => [symbol, tapePrice(session, grouped.get(symbol) ?? [])]));
}
