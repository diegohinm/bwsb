/**
 * MARKET DATA COVERAGE — operator script (never scheduled).
 *
 *   npm run market:coverage
 *       Report: coverage rows by dataset/schema/interval/status, records, and
 *       the newest publication end recorded. Database reads only.
 *
 *   npm run market:coverage -- revisions --since 2026-12-01
 *       Lists dates the provider (re)generated AFTER our coverage for them was
 *       fetched (Databento metadata.get_dataset_condition, which is free).
 *       Changes nothing: it only names candidate corrections.
 *
 *   npm run market:coverage -- invalidate --from 2026-12-22T00:00:00Z --to 2026-12-23T00:00:00Z \
 *       [--schema ohlcv-1m --interval 1m] [--symbols SPY,NVDA] --reason "provider correction" [--execute]
 *       DRY RUN by default: counts the rows that would be invalidated. With
 *       --execute they are marked `invalidated` (kept for audit) and the next
 *       acquisition re-buys exactly those intervals, once.
 */
import { DATABENTO_CONFIG } from "../services/market-data/providers/databento.config.js";
import { databentoMarketDataProvider } from "../services/market-data/providers/databentoMarketData.provider.js";
import { invalidateCoverage } from "../services/market-data/marketCoverage.js";
import { CANDLE_TIMEFRAMES, type CandleTimeframe } from "../services/market-data/marketData.types.js";
import { disconnectPrisma, prisma } from "../lib/prisma.js";
import { isMainModule } from "../lib/jobRunner.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function report(): Promise<void> {
  const rows = await prisma.marketDataCoverage.groupBy({
    by: ["provider", "dataset", "dataSchema", "interval", "status"],
    _count: { _all: true },
    _sum: { records: true },
    _max: { publishedThrough: true, fetchedAt: true },
  });
  console.log(JSON.stringify(rows.map((r) => ({
    provider: r.provider,
    dataset: r.dataset,
    schema: r.dataSchema,
    interval: r.interval,
    status: r.status,
    rows: r._count._all,
    records: r._sum.records ?? 0,
    newestPublishedThrough: r._max.publishedThrough,
    newestFetchedAt: r._max.fetchedAt,
  })), null, 2));
}

async function revisions(): Promise<void> {
  const since = arg("since") ?? new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  const until = arg("until") ?? new Date().toISOString().slice(0, 10);
  const conditions = await databentoMarketDataProvider.datasetConditions(since, until);
  const candidates = [];
  for (const c of conditions) {
    const dayStart = new Date(`${c.date}T00:00:00Z`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const fetched = await prisma.marketDataCoverage.aggregate({
      _max: { fetchedAt: true },
      _count: { _all: true },
      where: {
        provider: "databento",
        dataset: DATABENTO_CONFIG.equitiesDataset,
        status: { in: ["covered", "empty"] },
        rangeStart: { lt: dayEnd },
        rangeEnd: { gt: dayStart },
      },
    });
    const lastFetch = fetched._max.fetchedAt;
    const modified = c.lastModifiedDate ? new Date(`${c.lastModifiedDate}T23:59:59Z`) : null;
    // Date granularity: a same-day modification after our fetch is reported too.
    if (lastFetch && modified && modified.getTime() > lastFetch.getTime()) {
      candidates.push({ date: c.date, condition: c.condition, lastModifiedDate: c.lastModifiedDate, coverageRows: fetched._count._all, lastFetchedAt: lastFetch });
    } else if (lastFetch && c.condition === "degraded") {
      candidates.push({ date: c.date, condition: c.condition, lastModifiedDate: c.lastModifiedDate, coverageRows: fetched._count._all, lastFetchedAt: lastFetch });
    }
  }
  console.log(JSON.stringify({ since, until, datesChecked: conditions.length, candidates }, null, 2));
}

async function invalidate(): Promise<void> {
  const from = new Date(arg("from") ?? "");
  const to = new Date(arg("to") ?? "");
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw new Error("invalid --from/--to");
  const interval = (arg("interval") ?? "1m") as CandleTimeframe;
  if (!(CANDLE_TIMEFRAMES as readonly string[]).includes(interval)) throw new Error(`--interval must be one of ${CANDLE_TIMEFRAMES.join(", ")}`);
  const reason = arg("reason");
  if (!reason) throw new Error("--reason is required");
  const result = await invalidateCoverage({
    key: {
      provider: "databento",
      dataset: arg("dataset") ?? DATABENTO_CONFIG.equitiesDataset,
      schema: arg("schema") ?? DATABENTO_CONFIG.equitiesSchema,
      interval,
    },
    symbols: arg("symbols")?.split(",").filter(Boolean),
    from,
    to,
    reason,
    dryRun: !flag("execute"),
  });
  console.log(JSON.stringify({ mode: result.dryRun ? "dry-run" : "execute", rows: result.rows }, null, 2));
}

async function main(): Promise<void> {
  const command = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "report";
  if (command === "report") return report();
  if (command === "revisions") return revisions();
  if (command === "invalidate") return invalidate();
  throw new Error(`unknown command ${command}: report | revisions | invalidate`);
}

if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
