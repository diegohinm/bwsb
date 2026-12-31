import {
  buildRedditContentPolicy,
  setRedditContentPolicyForTests,
  type RedditContentPolicy,
} from "../../../config/redditContentPolicy.js";
import { setAnalyticsCorpusReaderForTests } from "../redditContentPresentation.service.js";

/**
 * Tests that exercise a surface showing Reddit content or statistics derived
 * from it must say which policy they run under: the production default shows
 * nothing. This sets an explicit, in-memory policy (never `.env`) and an
 * in-memory "stored corpus" for the analytics check, and returns the undo.
 */

export type TestPolicyOptions = {
  /** Global and per-provider display mode for the providers listed. Default preview. */
  mode?: "disabled" | "metadata_only" | "preview" | "full";
  analytics?: boolean;
  /** Providers granted the mode/analytics. Default arctic_shift and mock. */
  providers?: string[];
  /**
   * Provenances the analytics check sees as stored. Default the providers;
   * "database" keeps the real check (integration tests, which have rows).
   */
  corpus?: (string | null)[] | "database";
  usernames?: boolean;
  extra?: Record<string, string>;
};

const PREFIX: Record<string, string> = {
  arctic_shift: "ARCTIC_SHIFT",
  pullpush: "PULLPUSH",
  fetchlayer: "FETCHLAYER",
  socialtap: "SOCIALTAP",
  scrapecreators: "SCRAPECREATORS",
  mindcase: "MINDCASE",
  reddit_official: "REDDIT_OFFICIAL",
  brandwatch: "BRANDWATCH",
  mock: "MOCK",
};

export function testRedditPolicy(options: TestPolicyOptions = {}): RedditContentPolicy {
  const mode = options.mode ?? "preview";
  const analytics = options.analytics ?? true;
  const providers = options.providers ?? ["arctic_shift", "mock"];
  const env: Record<string, string> = {
    REDDIT_CONTENT_DISPLAY_MODE: mode,
    REDDIT_ANALYTICS_ENABLED: String(analytics),
    ...(mode === "full" ? { REDDIT_CONTENT_FULL_DISPLAY_ENABLED: "true" } : {}),
  };
  for (const p of providers) {
    const prefix = PREFIX[p];
    if (!prefix) throw new Error(`unknown test provider ${p}`);
    env[`${prefix}_CONTENT_DISPLAY_MODE`] = mode;
    env[`${prefix}_ANALYTICS_ENABLED`] = String(analytics);
    if (options.usernames) env[`${prefix}_USERNAME_DISPLAY_ENABLED`] = "true";
  }
  return buildRedditContentPolicy({ ...env, ...options.extra }, { production: false });
}

export function useTestRedditPolicy(options: TestPolicyOptions = {}): () => void {
  setRedditContentPolicyForTests(testRedditPolicy(options));
  const corpus = options.corpus ?? options.providers ?? ["arctic_shift", "mock"];
  setAnalyticsCorpusReaderForTests(corpus === "database" ? undefined : async () => corpus);
  return () => {
    setRedditContentPolicyForTests(undefined);
    setAnalyticsCorpusReaderForTests(undefined);
  };
}
