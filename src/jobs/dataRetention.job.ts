import { isMainModule, runJobAsScript, type JobMetadata } from "../lib/jobRunner.js";
import { runDataRetention } from "../services/retention/dataRetention.service.js";

/**
 * WORKER JOB — daily rolling retention (services/retention/dataRetention.service.ts).
 *
 * A DRY RUN until REDDIT_RETENTION_ENABLED / MARKET_RETENTION_ENABLED are set:
 * it counts what it would delete, per table, and records that in worker_runs
 * so the impact can be reviewed before anything is removed. Database only —
 * no provider is ever contacted.
 */
export async function dataRetention(): Promise<JobMetadata> {
  const report = await runDataRetention();
  const deleted = report.tables.reduce((sum, t) => sum + t.deletedRows, 0);
  return {
    ...(deleted === 0 ? { status: "success_without_change" as const } : {}),
    dryRun: report.dryRun,
    marketDryRun: report.marketDryRun,
    retentionDays: report.retentionDays,
    tables: report.tables,
    deletedRows: deleted,
    durationMs: report.durationMs,
  };
}

if (isMainModule(import.meta.url)) {
  await runJobAsScript("dataRetention", dataRetention);
}
