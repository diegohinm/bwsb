import { isMainModule } from "../lib/jobRunner.js";
import { disconnectPrisma } from "../lib/prisma.js";
import {
  redactRedditContent,
  type DeletionReason,
  type DeletionRequest,
} from "../services/social/redditContentDeletion.service.js";

/**
 * npm run reddit:redact -- --kind comment --ids abc123,def456 --reason author_deleted [--execute]
 *
 * Redacts specific Reddit posts or comments that must no longer be shown
 * (services/social/redditContentDeletion.service.ts). WITHOUT --execute it only
 * counts what would be redacted and writes nothing. Prints counts, never
 * content. An operator tool: nothing schedules it.
 */

const REASONS: readonly DeletionReason[] = ["author_deleted", "moderator_removed", "account_deleted", "provider_notice", "reddit_notice"];

export function parseArgs(argv: readonly string[]): { requests: DeletionRequest[]; execute: boolean } {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const kind = value("--kind");
  if (kind !== "post" && kind !== "comment") throw new Error("--kind must be post or comment");
  const reason = value("--reason") as DeletionReason | undefined;
  if (!reason || !REASONS.includes(reason)) throw new Error(`--reason must be one of ${REASONS.join(", ")}`);
  const ids = (value("--ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^(t[13]_)?[a-z0-9]{1,16}$/i.test(s));
  if (ids.length === 0) throw new Error("--ids must list at least one Reddit id");
  return { requests: ids.map((redditId) => ({ kind, redditId, reason })), execute: argv.includes("--execute") };
}

if (isMainModule(import.meta.url)) {
  const { requests, execute } = parseArgs(process.argv.slice(2));
  redactRedditContent(requests, { execute })
    .then((plan) => {
      console.log(JSON.stringify({ ...plan, mode: execute ? "EXECUTED" : "DRY RUN (nothing written)" }, null, 2));
    })
    .catch((err: unknown) => {
      console.error("[reddit:redact] failed:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => void disconnectPrisma());
}
