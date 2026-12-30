/**
 * HISTORICAL REDDIT RECOVERY — operator script (never scheduled).
 *
 *   npm run reddit:recover -- --type comments --from 2026-12-17T00:00:00Z
 *       DRY RUN (default): prints the missing ranges (latest 48 h first) and
 *       the request/cost estimate. No provider call, no database write.
 *
 *   npm run reddit:recover -- --type comments --from … --execute --max-requests 50
 *       Creates reddit_recovery_jobs rows and works through them against the
 *       FREE archive, at most --max-requests requests in total. Stops cleanly.
 *
 *   npm run reddit:recover -- --resume <job-id> --max-requests 50
 *       Continues a paused job from its cursor.
 *
 * Paid providers are refused unless REDDIT_PAID_BACKFILL_ENABLED=true AND their
 * historical contract is verified (none is, today).
 */
import { ACTIVE_REDDIT_COMMUNITIES } from "../config/redditCommunities.js";
import { disconnectPrisma } from "../lib/prisma.js";
import { isMainModule } from "../lib/jobRunner.js";
import { refreshRedditRuntimeConfig } from "../services/reddit/redditRuntimeConfig.js";
import { createRecoveryJobs, planRecovery, runRecoveryJob } from "../services/reddit/historicalRecovery.service.js";
import { isRedditSourceId } from "../services/reddit/sources/catalog.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
  const maxRequests = Math.max(1, Math.min(10_000, Number(arg("max-requests") ?? 20)));
  const resume = arg("resume");
  if (resume) {
    await refreshRedditRuntimeConfig();
    console.log(JSON.stringify(await runRecoveryJob({ jobId: resume, maxRequests }), null, 2));
    return;
  }

  const type = (arg("type") ?? "comments").toUpperCase();
  if (type !== "POSTS" && type !== "COMMENTS") throw new Error("--type must be posts or comments");
  const subreddit = (arg("community") ?? ACTIVE_REDDIT_COMMUNITIES[0] ?? "wallstreetbets").toLowerCase();
  const to = arg("to") ? new Date(arg("to")!) : new Date();
  const from = arg("from") ? new Date(arg("from")!) : new Date(to.getTime() - 48 * 3_600_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) throw new Error("invalid --from/--to");
  const provider = arg("provider") ?? "arctic_shift";
  if (!isRedditSourceId(provider)) throw new Error(`unknown provider ${provider}`);

  const plan = await planRecovery({ subreddit, contentType: type, from, to, provider });
  console.log(JSON.stringify({ mode: flag("execute") ? "execute" : "dry-run", ...plan }, null, 2));
  if (!flag("execute")) return;
  if (plan.blocker) throw new Error(`Recovery refused: ${plan.blocker}`);

  await refreshRedditRuntimeConfig();
  const ids = await createRecoveryJobs(plan, { maxRequests, dryRun: false });
  let budget = maxRequests;
  for (const id of ids) {
    if (budget <= 0) break;
    const result = await runRecoveryJob({ jobId: id, maxRequests: budget });
    budget -= result.requestsMade;
    console.log(JSON.stringify(result));
    if (result.status === "failed") break;
  }
}

// Guarded: importing this file (a test, an auto-import) must do nothing.
if (isMainModule(import.meta.url)) {
  main()
    .catch((err) => {
      console.error("[reddit-recover]", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
