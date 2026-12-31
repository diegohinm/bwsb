import "dotenv/config";
import { z } from "zod";

import { defaultLogLevel, logLevelSchema } from "./logLevel.js";

/**
 * Schema for all environment variables the backend depends on.
 * Server-side only — never expose these values to the frontend.
 *
 * Auth model:
 *  - PRIMARY auth is email + password (see services/auth/*). It needs only the
 *    database, a session secret and (optionally) SMTP.
 *  - Reddit OAuth is OPTIONAL and disabled until fully configured. Its env vars
 *    are therefore all optional and the app starts fine without them. Use
 *    `isRedditOAuthConfigured` to decide whether the OAuth routes are live.
 *
 * Notes on the two "database" URLs:
 *  - DATABASE_URL is a PostgreSQL connection string used by Prisma, the raw pg
 *    pool and the auth tables. This is the app's own database.
 *  - SUPABASE_URL is the Supabase REST endpoint used by the tickers feature.
 */

/**
 * The non-production session-secret fallback. It is in the source code, so it
 * is public: production refuses it (see productionEnvSchema).
 */
const DEV_SESSION_SECRET = "dev-only-insecure-session-secret-change-me";

/** Placeholder values that must be treated as "not configured". */
const REDDIT_ID_PLACEHOLDER = "your_reddit_client_id";
const REDDIT_SECRET_PLACEHOLDER = "your_reddit_client_secret";
const GOOGLE_ID_PLACEHOLDER = "your_google_client_id";
const GOOGLE_SECRET_PLACEHOLDER = "your_google_client_secret";

const boolFromString = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return fallback;
      return v.trim().toLowerCase() === "true" || v.trim() === "1";
    });

const optionalNonEmpty = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined));

/**
 * Integer env var with a safe fallback. A missing, blank or unparseable value
 * yields `fallback` instead of failing startup, and the result is clamped to
 * `min`/`max` — an operator typo can never turn into an unbounded request rate.
 */
const intEnv = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === "") return fallback;
      const n = Number(v.trim());
      if (!Number.isFinite(n)) return fallback;
      return Math.min(max, Math.max(min, Math.trunc(n)));
    });

/**
 * The connection settings: the app database and the Supabase admin client.
 *
 * They are validated in two places, on purpose:
 *
 *  - NODE_ENV=production: exactly as strictly as every other variable, at
 *    import. A production process without them never starts.
 *  - Anywhere else: a value that IS set must still be well-formed (checked at
 *    import), but a MISSING one is reported the moment something reads it —
 *    `env.DATABASE_URL` throws, naming the variable. The API and the worker
 *    still refuse to start without them (see `assertConnectionEnv`).
 *
 * What the split buys: importing a module whose import graph happens to reach
 * lib/prisma.ts — a formatter, a pure ranking function under unit test — no
 * longer exits the process for want of credentials it never uses. The unit
 * suite runs in CI with none at all; only the integration suite gets them.
 */
export const CONNECTION_ENV_KEYS = [
  "DATABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
] as const;
export type ConnectionEnvKey = (typeof CONNECTION_ENV_KEYS)[number];

const connectionSchema = {
  // App database (Prisma + raw pg pool + session/auth tables).
  DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, {
      message: "DATABASE_URL must be a postgres:// or postgresql:// URL",
    }),

  // Supabase REST client (existing tickers feature).
  SUPABASE_URL: z.string().url({ message: "SUPABASE_URL must be a valid URL" }),
  SUPABASE_SERVICE_ROLE_KEY: z
    .string()
    .min(1, { message: "SUPABASE_SERVICE_ROLE_KEY is required" }),
};

/** Outside production: blank counts as unset; anything else must be valid. */
const deferredConnection = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    schema.optional(),
  );

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  /**
   * Which process this is. The deployment runs TWO services from this repo:
   *   api    → src/server.ts. Serves HTTP, reads DB/cache ONLY. Never calls
   *            Mindcase or Databento on a user request.
   *   worker → src/worker.ts. Runs the ingestion jobs, calls the providers,
   *            writes snapshots to the DB. Exposes no HTTP.
   *   all    → single-process local development (default): the API also allows
   *            provider calls, so `npm run dev` alone still works.
   */
  SERVICE_ROLE: z.enum(["api", "worker", "all"]).default("all"),

  /**
   * Minimum level for the JSON logs (lib/logger.ts): fatal | error | warn |
   * info | debug | trace | silent. Unset/blank → the NODE_ENV default (info in
   * production, debug in development, warn in test; resolved into
   * env.LOG_LEVEL below). An unknown value stops the process at startup — see
   * config/logLevel.ts.
   */
  LOG_LEVEL: logLevelSchema,

  // Public origin of the frontend, and the ONLY allowed CORS origin.
  //
  // Both spellings are accepted as INPUT: FRONTEND_ORIGIN is the schema name,
  // FRONTEND_URL is what most hosting guides (and Render's own docs) call it.
  // Reading only one while an operator sets the other is silent
  // misconfiguration that surfaces as a CORS failure in production.
  FRONTEND_ORIGIN: optionalNonEmpty,
  FRONTEND_URL: optionalNonEmpty,

  /**
   * How many reverse proxies sit in front of the API (Express `trust proxy`).
   * Unset → 1 in production (Render's proxy), 0 elsewhere. It decides `req.ip`,
   * which keys the rate limiters, and lets Secure cookies work behind TLS
   * termination. Too high and a client can spoof its IP through
   * X-Forwarded-For; see config/trustProxy.ts.
   */
  TRUST_PROXY_HOPS: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(0).max(10).optional(),
  ),
  BACKEND_URL: z.string().url().default("http://localhost:4000"),

  // Connection settings — see CONNECTION_ENV_KEYS above. In production the
  // schema is extended with the strict versions (`productionEnvSchema`).
  DATABASE_URL: deferredConnection(connectionSchema.DATABASE_URL),
  SUPABASE_URL: deferredConnection(connectionSchema.SUPABASE_URL),
  SUPABASE_SERVICE_ROLE_KEY: deferredConnection(connectionSchema.SUPABASE_SERVICE_ROLE_KEY),

  // Session signing secret for the new email-auth session cookie (yt_session)
  // and the legacy express-session cookie. Defaulted in non-production so the
  // backend always starts locally; set a strong value in production.
  APP_SESSION_SECRET: z
    .string()
    .min(16, { message: "APP_SESSION_SECRET must be at least 16 characters" })
    .default(DEV_SESSION_SECRET),

  // ── Email (verification + password reset) ──────────────────────────────────
  //
  // Deliberately NOT declared here. The SMTP variables — SMTP_HOST, SMTP_PORT,
  // SMTP_SECURE, SMTP_USER, SMTP_PASSWORD (or SMTP_PASS), SMTP_FROM (or
  // EMAIL_FROM) and DEV_EMAIL_MODE — are read and normalized in config/smtp.ts,
  // which owns the port/secure pairing and strips the spaces out of a Google app
  // password. Declaring them in two places is how a configured SMTP_FROM ended
  // up being ignored, so there is exactly one parser.

  // ── Service-to-service (worker → API realtime events) ──────────────────────
  /**
   * Shared secret the worker presents on /api/internal/reddit/events.
   *
   * MUST be byte-identical in both services. When it is unset the internal
   * endpoint refuses every request — an unauthenticated broadcast channel is
   * worse than no channel, so it fails closed rather than open.
   */
  WORKER_INTERNAL_SECRET: optionalNonEmpty,
  /**
   * WORKER ONLY: where to POST realtime events, e.g.
   * https://yolopulse-api.onrender.com. Unset means the worker persists to the
   * database and publishes nothing — degraded, never broken.
   */
  API_INTERNAL_URL: optionalNonEmpty,
  /** Reserved for a future Pub/Sub transport. Nothing reads it yet. */
  REDIS_URL: optionalNonEmpty,

  // ── Reddit OAuth 2.0 (OPTIONAL / future) ───────────────────────────────────
  // All optional. The client secret is server-side only and never sent to the
  // frontend. See isRedditOAuthConfigured below.
  REDDIT_CLIENT_ID: optionalNonEmpty,
  REDDIT_CLIENT_SECRET: optionalNonEmpty,
  REDDIT_REDIRECT_URI: optionalNonEmpty,
  REDDIT_USER_AGENT: optionalNonEmpty,

  // Reddit username users send their verification code to (inbound only).
  REDDIT_VERIFICATION_USERNAME: z.string().default("yolo-terminal"),

  // ── Google OAuth 2.0 (OPTIONAL) ─────────────────────────────────────────────
  // All optional so the backend always starts. The client secret is server-side
  // only and never sent to the frontend. See isGoogleOAuthConfigured below.
  GOOGLE_CLIENT_ID: optionalNonEmpty,
  GOOGLE_CLIENT_SECRET: optionalNonEmpty,
  GOOGLE_REDIRECT_URI: optionalNonEmpty,

  // Shared secret for the admin-only Reddit-verification review endpoints.
  ADMIN_SECRET: optionalNonEmpty,

  /**
   * Comma-separated emails treated as administrators.
   *
   * The app has no user-role column: identity is email-based and every account
   * is equal. This allowlist is the ONLY thing that makes a signed-in user an
   * admin, and it exists so internal tooling can be reached in production
   * without putting ADMIN_SECRET in a browser.
   *
   * Empty (the default) means NOBODY is an admin — internal pages are then
   * development-only. Compared case-insensitively against the user's email.
   */
  ADMIN_EMAILS: optionalNonEmpty,

  // ── Social data provider (Reddit-like posts/comments/pulse) ────────────────
  // The app never scrapes Reddit. Data comes from a swappable third-party
  // provider queried server-side, or from local demo fixtures.
  //   mock            → centralized local fixtures (default, always available)
  //   mindcase        → third-party aggregator (needs MINDCASE_API_KEY)
  //   brandwatch      → reserved for a future enterprise provider
  //   reddit_official → reserved for the official API once credentials exist
  //   off             → provider disabled; endpoints return an explicit empty
  //                     state instead of data
  SOCIAL_DATA_PROVIDER: z
    .enum(["mock", "mindcase", "brandwatch", "reddit_official", "off"])
    .default("mock"),
  // Server-side only — never sent to the frontend.
  MINDCASE_API_KEY: optionalNonEmpty,
  MINDCASE_BASE_URL: optionalNonEmpty,

  // ── Mindcase rate-limit guards (all optional, safe defaults) ───────────────
  // Mindcase is metered and answers 429 when pushed. These four knobs bound how
  // hard the provider may hit it. Lower MINDCASE_MAX_CONCURRENCY to 1 if 429s
  // persist. See services/social/providers/mindcaseSocialData.provider.ts.
  /** How many subreddits may be fetched at the same time. */
  MINDCASE_MAX_CONCURRENCY: intEnv(2, 1, 16),
  /** Minimum delay between two `/jobs/{id}/results` polls. */
  MINDCASE_POLL_INTERVAL_MS: intEnv(3_000, 250, 60_000),
  /** Max number of result polls before a job is given up on. */
  MINDCASE_MAX_POLLS: intEnv(10, 1, 100),
  /** Retries after a 429 / 5xx before failing with a controlled error. */
  MINDCASE_MAX_RETRIES: intEnv(3, 0, 10),

  // ── Reddit data providers (Mindcase / Arctic Shift) ───────────────────────
  // Only these two knobs live here; the provider selection itself
  // (REDDIT_DATA_MODE, REDDIT_PRIMARY_PROVIDER, the REDDIT_ENABLE_* flags,
  // timeouts and the per-provider settings) is parsed and cross-validated in
  // config/redditDataConfig.ts, which owns that whole surface.
  /**
   * WORKER: whether the Reddit ingestion job is scheduled at all.
   *
   * Defaults to FALSE so deploying this code does not silently start spending
   * provider quota. Set it to true in the environment to turn ingestion on;
   * REDDIT_DATA_MODE then decides which upstream(s) run.
   */
  REDDIT_INGESTION_ENABLED: boolFromString(false),
  /**
   * WORKER KILL SWITCH for EVERY Reddit acquisition job: post and comment sync,
   * the Banbet stream, the legacy ingestion job and the paced archive loop.
   * False: the jobs keep their schedule and record a run, but fetch nothing
   * (success_without_change), and everything already stored is still served.
   * Default true: acquisition then follows the per-provider flags as before.
   */
  REDDIT_ACQUISITION_ENABLED: boolFromString(true),
  /**
   * WORKER KILL SWITCH for settlement (resolveYoloBets). False: no prediction
   * is won or lost, so the weekly and monthly tournament boards stop moving.
   * Bets stay active and settle on the first run after it is switched back on;
   * retention keeps the evidence bars of every active bet.
   */
  TOURNAMENT_SETTLEMENT_ENABLED: boolFromString(true),
  /**
   * WORKER KILL SWITCH for market data acquisition: the quote refresh, the bar
   * queue (enqueue and drain) and prediction-evidence acquisition request
   * nothing from the market provider. Stored quotes and bars are still served,
   * labelled by their age; a switched-off feed never serves mock data.
   * Default true. MARKET_PREDICTION_ACQUISITION_ENABLED still gates its own job.
   */
  MARKET_DATA_ACQUISITION_ENABLED: boolFromString(true),
  /** WORKER: seconds between Reddit ingestion runs. */
  REDDIT_INGESTION_REFRESH_SECONDS: intEnv(900, 60, 86_400),

  /**
   * WORKER: whether the daily NYSE ticker-catalog refresh is scheduled.
   *
   * Defaults to TRUE: unlike the provider jobs this costs no quota — it is one
   * public 500 KB text file per day — and a stale ticker catalog silently
   * degrades every symbol-matching surface. The manual command runs regardless
   * of this flag, so a maintainer can always force a refresh.
   */
  TICKER_CATALOG_ENABLED: boolFromString(true),
  /** WORKER: Nasdaq-listed equities and ETFs. */
  NASDAQ_LISTED_SOURCE_URL: z
    .string()
    .url()
    .default("https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"),
  /** WORKER: every other US venue — NYSE, NYSE American, NYSE Arca, Cboe BZX, IEX. */
  OTHER_LISTED_SOURCE_URL: z
    .string()
    .url()
    .default("https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt"),
  /**
   * WORKER: whether Cboe index symbols (SPX, VIX, RUT) are imported.
   *
   * Separately switchable because it is the one source outside Nasdaq Trader:
   * if Cboe moves the endpoint, this can be turned off without stopping the
   * equity refresh, and the existing index rows stay exactly as they are.
   */
  CBOE_INDEX_CATALOG_ENABLED: boolFromString(true),
  /** WORKER: official Cboe US index definitions (JSON). */
  CBOE_INDEX_CATALOG_SOURCE_URL: z
    .string()
    .url()
    .default("https://cdn.cboe.com/api/global/us_indices/definitions/all_indices.json"),
  /** WORKER: milliseconds between catalog refreshes. Once a day is plenty. */
  TICKER_CATALOG_REFRESH_INTERVAL_MS: intEnv(86_400_000, 60_000, 7 * 86_400_000),
  /** WORKER: how long to wait for the directory download before giving up. */
  TICKER_CATALOG_REQUEST_TIMEOUT_MS: intEnv(30_000, 1_000, 300_000),

  /** WORKER: seconds between social ingestion runs (refreshSocialPulse). */
  SOCIAL_DATA_REFRESH_SECONDS: intEnv(600, 60, 86_400),
  /** WORKER: seconds between ticker-strip snapshot runs. */
  TICKER_STRIP_REFRESH_SECONDS: intEnv(300, 60, 86_400),
  /**
   * WORKER: seconds between Market Pulse snapshot runs. Pure database
   * derivation (no provider), so this paces freshness, not cost. The API reads
   * it too: a snapshot older than three intervals is reported stale.
   */
  MARKET_PULSE_REFRESH_SECONDS: intEnv(300, 60, 86_400),
  /**
   * WORKER: seconds between WSB portfolio/banbet runs. Both jobs derive from
   * data already in the database, so this paces CPU and writes — no provider
   * quota is involved and it can safely be shortened.
   */
  WSB_REFRESH_SECONDS: intEnv(900, 60, 86_400),
  /**
   * WORKER: seconds between Arena ranking runs. Both Arena jobs read stored
   * data only, so this paces CPU and writes — no provider quota is involved.
   */
  ARENA_REFRESH_SECONDS: intEnv(900, 60, 86_400),

  // ── Earnings calendar ──────────────────────────────────────────────────────
  // Which earnings source the WORKER pulls report dates from. `none` is the
  // default and leaves the calendar empty rather than inventing dates for real
  // companies; `mock` is synthetic and refused in production; `fixture` reads
  // the JSON file at EARNINGS_FIXTURE_PATH.
  EARNINGS_DATA_PROVIDER: z.enum(["none", "mock", "fixture"]).default("none"),
  EARNINGS_FIXTURE_PATH: z.string().optional(),
  /**
   * WORKER: seconds between earnings refreshes. Default 6h — earnings dates
   * move on the scale of days, and the provider is metered. The floor is
   * deliberately an hour: there is no legitimate reason to poll faster.
   */
  EARNINGS_REFRESH_SECONDS: intEnv(21_600, 3_600, 604_800),

  // ── Discussion (realtime ticker feed) ──────────────────────────────────────
  /**
   * API: how often the change source looks for new social rows, in ms. This is
   * a DATABASE poll, not a provider one — one pair of queries per tick for the
   * whole server, and only while somebody has the tab open. The 2–5s target
   * latency lives here; the floor stops it being turned into a hot loop.
   */
  DISCUSSION_POLL_MS: intEnv(3_000, 1_000, 60_000),

  // How long a social payload is cached before the provider is queried again.
  // SOCIAL_DATA_CACHE_TTL_SECONDS is the canonical name; SOCIAL_CACHE_TTL_SECONDS
  // is accepted as a legacy alias. Resolved into env.SOCIAL_CACHE_TTL_SECONDS below.
  SOCIAL_DATA_CACHE_TTL_SECONDS: z.coerce.number().int().positive().optional(),
  SOCIAL_CACHE_TTL_SECONDS: z.coerce.number().int().positive().optional(),

  // ── Market data provider (equities + overnight) ────────────────────────────
  // Fully separate from the social/pulse provider above. Provider keys are read
  // only here (backend) and never sent to the frontend.
  //
  // INTENTIONALLY MINIMAL: the ONLY market-data env vars are the six below.
  // Everything else — Databento base URL, equities/overnight/options schemas,
  // the options dataset, symbology types, and the live/real-time/overnight
  // PUBLIC toggles — lives as internal defaults in code (see
  // services/market-data/providers/databento.config.ts). Change those constants,
  // not the environment, to retune Databento.
  //   mock | databento | polygon | alpaca | twelvedata
  MARKET_DATA_PROVIDER: z
    .enum(["mock", "databento", "polygon", "alpaca", "twelvedata"])
    .default("mock"),
  // Display/safety mode. `delayed` is the safe default; `realtime` is never
  // presented publicly in safe mode (see marketData.service) so nothing is ever
  // labeled real-time without an explicit internal-config change.
  MARKET_DATA_MODE: z
    .enum(["mock", "delayed", "realtime", "end_of_day"])
    .default("delayed"),
  MARKET_DATA_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(10),

  /**
   * Master switch for EXTENDED-HOURS support: premarket, after-hours and the
   * overnight session.
   *
   * Defaults to FALSE — the product then works exclusively with the US regular
   * session, 09:30–16:00 America/New_York. With the flag off:
   *   - the worker never requests overnight/extended data from Databento;
   *   - extended-hours changes are not computed;
   *   - premarket / after-hours / overnight snapshots are not persisted;
   *   - reads only serve session="regular" rows, and outside market hours the
   *     last regular-session close is returned, clearly labeled as such.
   *
   * The implementation is NOT deleted — it stays behind this flag. Setting it
   * back to true restores every extended-hours path.
   */
  ENABLE_EXTENDED_HOURS: boolFromString(false),
  /**
   * How far behind real-time the published market data is, in minutes. Shown in
   * the UI ("Delayed 15m") and stored on every worker-written quote/mover row.
   */
  MARKET_DATA_DELAY_MINUTES: intEnv(15, 0, 1_440),
  /**
   * WORKER: seconds between market quote ingestion runs.
   *
   * Default 300, not 60: the delayed path pulls historical bars for the whole
   * watchlist (measured 40-80s per run), and a historical dataset republishes
   * roughly once a day — a 60s loop would fetch continuously for data that has
   * not moved. Lower it only if you move to a feed that updates intraday.
   */
  MARKET_DATA_REFRESH_SECONDS: intEnv(300, 15, 86_400),
  /** WORKER: seconds between market movers snapshot runs. */
  MARKET_MOVERS_REFRESH_SECONDS: intEnv(60, 15, 86_400),

  // Databento — backend-only. The API key plus the two account-specific dataset
  // ids are the ONLY Databento env vars. Blank key = misconfigured → mock
  // fallback (the app never crashes). Schemas/URL/options/flags are code defaults.
  DATABENTO_API_KEY: optionalNonEmpty,
  DATABENTO_DATASET: optionalNonEmpty,
  DATABENTO_OVERNIGHT_DATASET: optionalNonEmpty,

  // ── Mindcase ingestion cadence + cost control ──────────────────────────────
  //
  // MINDCASE BILLS PER ROW RETURNED, ~$0.005 each. Not per request: a response
  // of fifty rows already in the database costs exactly what fifty new ones
  // cost. Every knob below exists to reduce ROWS, and counting HTTP requests
  // would measure none of them.
  //
  // The agent has NO server-side time filter — no `after`, `since`, `cursor` or
  // `page`; it crawls a Reddit listing URL and returns the newest N. So
  // "incremental" cannot mean "ask for what changed". It means: ask for the
  // smallest N that plausibly covers what changed, and stop the moment a
  // known id appears. See services/reddit/redditSync.service.ts.

  /** Minutes between post syncs. Posts only discover threads; 10 is ample. */
  REDDIT_POSTS_INTERVAL_MINUTES: intEnv(10, 1, 1_440),
  /**
   * Minutes between comment syncs WHILE THE US MARKET IS OPEN.
   *
   * One minute is an incremental attempt, not a reload: it asks for a small
   * page and stops at the first id already stored.
   */
  REDDIT_COMMENTS_MARKET_OPEN_INTERVAL_MINUTES: intEnv(1, 1, 1_440),
  /** Minutes between comment syncs when the market is closed. */
  REDDIT_COMMENTS_MARKET_CLOSED_INTERVAL_MINUTES: intEnv(10, 1, 1_440),

  /**
   * Rows requested per post sync.
   *
   * Ten minutes of r/wallstreetbets is typically 5–15 new posts, so 50 was
   * buying roughly 35 duplicates every cycle. This is an UPPER BOUND — the
   * adaptive sizer asks for less when the last sync found little.
   */
  REDDIT_POSTS_FETCH_LIMIT: intEnv(25, 1, 100),
  /** Rows requested per comment sync. */
  REDDIT_COMMENTS_FETCH_LIMIT: intEnv(20, 1, 100),
  /**
   * Floor for the adaptive sizer, so it can never shrink to a request too small
   * to notice a burst. Below roughly ten rows the boundary check stops being
   * able to tell "nothing new" from "the page was too short to reach the
   * boundary".
   */
  REDDIT_MIN_FETCH_LIMIT: intEnv(10, 1, 100),

  /**
   * Seconds of overlap re-requested around the checkpoint.
   *
   * Provider timestamps are coarse and arrival order is not guaranteed, so a
   * strict `> lastSeen` boundary drops items written in the same second. Thirty
   * seconds of overlap costs a handful of rows; thirty MINUTES would cost the
   * saving this refactor exists to produce.
   */
  REDDIT_SYNC_OVERLAP_SECONDS: intEnv(30, 0, 3_600),

  /**
   * Hard cap on requests per stream per sync.
   *
   * TWO, not five. Each extra page is another full page of billable rows, and
   * the boundary check means a second page is only ever reached when the first
   * was entirely new — a genuine burst. A high cap turns one bad day into a
   * large invoice.
   */
  REDDIT_MAX_PAGES_PER_SYNC: intEnv(2, 1, 10),
  /**
   * Cap when catching up after downtime. Deliberately not larger than the
   * normal cap: a worker that was off for eight hours must resume gradually
   * rather than spend the daily budget in its first minute.
   */
  REDDIT_MAX_PAGES_PER_CATCHUP: intEnv(3, 1, 20),

  /** How many threads one comment sweep may touch. Bounds a single run's spend. */
  REDDIT_COMMENT_THREADS_PER_SYNC: intEnv(2, 1, 50),
  /**
   * Empty syncs before a thread is retired. A thread nobody is commenting on
   * must leave the rotation, or the sweep grows without bound.
   */
  REDDIT_THREAD_IDLE_RUNS: intEnv(5, 1, 100),

  // ── Arctic Shift: the primary source ───────────────────────────────────────
  // The free public archive. It supports a real server-side `after`, so its
  // requests are genuinely incremental rather than "fetch the newest N and
  // discard what we already have" - which is why it can be primary and the
  // metered provider cannot.

  /**
   * Seconds of overlap re-requested around the Arctic Shift checkpoint.
   *
   * NOT COSMETIC. `after` is EXCLUSIVE upstream (verified against the live
   * API: querying `after=T` omits the item whose timestamp is exactly `T`), and
   * the archive routinely returns several items sharing one second. Asking for
   * strictly-greater-than the checkpoint therefore drops every sibling of the
   * checkpoint item, permanently. The overlap re-requests a small window and
   * de-duplication by Reddit id removes the repeats - which costs nothing here,
   * because this source does not bill per row.
   */
  ARCTIC_SHIFT_OVERLAP_SECONDS: intEnv(30, 0, 3_600),

  /**
   * How far behind the archive may fall before the fallback takes over.
   *
   * Measured as the median of `retrieved_on - created_utc` across a page - what
   * the archive itself says about its own indexing delay - never as the age of
   * the newest item. The latter conflates a lagging archive with a quiet
   * community and would hand a metered provider the overnight hours on a
   * perfectly healthy feed.
   */
  ARCTIC_SHIFT_MAX_LAG_MINUTES: intEnv(10, 1, 1_440),

  /**
   * Consecutive failures before the fallback takes over.
   *
   * THREE, not one. An isolated timeout or a single 5xx is normal operation for
   * any network call, and switching to a metered provider on the first one
   * would make every transient blip cost money. The counter lives on the cursor
   * row, so it survives a restart - a crash-looping worker cannot forget that
   * the primary is unhealthy and re-authorize spend on every boot.
   */
  ARCTIC_SHIFT_FAILURE_THRESHOLD: intEnv(3, 1, 100),

  /**
   * How long the primary stays benched before it is probed again.
   *
   * The probe is one free request. If it succeeds the fallback stops
   * immediately; if it fails the bench is renewed. Recovery therefore needs no
   * operator action and cannot be forgotten.
   */
  ARCTIC_SHIFT_RECOVERY_PROBE_MINUTES: intEnv(5, 1, 1_440),

  /**
   * Pages one Arctic Shift sync may walk.
   *
   * Bounds catch-up. A worker that was off for hours has a backlog wider than
   * one 100-row page, and must work it off across consecutive ticks rather than
   * in one unbounded loop - the cap is what makes "catch up" terminate. Higher
   * than the metered cap because these pages are free; the limit here protects
   * a free community service and the tick duration, not a budget.
   */
  ARCTIC_SHIFT_MAX_PAGES_PER_SYNC: intEnv(5, 1, 50),

  /**
   * The furthest back a COLD START is allowed to reach.
   *
   * WHY THERE HAS TO BE A FLOOR. The archive is ordered ascending and its
   * `after` is optional, so a first run with no checkpoint and no floor asks for
   * "the oldest content in this community" — and cheerfully begins ingesting the
   * subreddit from the year it was founded, one slow page at a time. That is not
   * a hypothetical: it is what happens, and the rows land in the same tables the
   * product reads.
   *
   * So a checkpoint older than this — or no checkpoint at all — is treated as no
   * usable position, and the window starts at the recent look-back instead.
   * Resuming after a normal outage still works, because a real gap is hours at
   * most; anything wider is a BACKFILL, which is a deliberate operation and not
   * something a routine tick should start on its own.
   */
  ARCTIC_SHIFT_MAX_CATCHUP_HOURS: intEnv(24, 1, 8_760),

  // ── The banbet bot's own stream ──────────────────────────────────────────
  //
  // FOUR VARIABLES, not the dozen a feature like this invites. Everything else
  // it needs — the archive's base URL, its request pacing, the worker's
  // interval — already exists and is reused rather than shadowed by a second
  // setting that could disagree with the first.

  /** Kill switch. False stops the dedicated stream; stored comments still ingest. */
  WSB_BANBET_ENABLED: boolFromString(true),

  /**
   * The bot that owns the protocol. CONFIGURABLE because it is the one thing
   * most likely to change without warning: if r/wallstreetbets moves the bot
   * to another handle, every banbet silently stops being a record, and a
   * redeploy to fix a string is a bad way to find that out.
   */
  WSB_BANBET_BOT_AUTHOR: z.string().trim().min(1).default("verified-trader"),

  WSB_BANBET_SUBREDDIT: z.string().trim().min(1).default("wallstreetbets"),

  /** Rows per archive request. The API rejects anything above 100. */
  WSB_BANBET_FETCH_LIMIT: intEnv(100, 1, 100),

  /**
   * How far a cold start reaches when there is no checkpoint. Deliberately
   * modest: recovering the full history is a BACKFILL, which is a deliberate
   * command, not something a first tick should begin on its own.
   */
  WSB_BANBET_INITIAL_LOOKBACK_DAYS: intEnv(35, 1, 3_650),

  /**
   * Rewind applied to the checkpoint before resuming. The archive's `after` is
   * EXCLUSIVE and several of the bot's comments can share one second, so
   * resuming exactly at the checkpoint can step over a sibling of the last row
   * stored. Re-reading a little is free — the upsert absorbs it — and a hole is
   * not recoverable without noticing it first.
   */
  WSB_BANBET_OVERLAP_SECONDS: intEnv(120, 0, 86_400),

  /** Abort an archive request that hangs. */
  WSB_BANBET_REQUEST_TIMEOUT_MS: intEnv(30_000, 1_000, 300_000),

  /**
   * How often the dedicated banbet loop ticks. A minute by default: the bot's
   * verdicts are what the leaderboard is made of, and one request to a free
   * archive is cheap enough that the interval is about freshness, not cost.
   */
  WSB_BANBET_REFRESH_SECONDS: intEnv(60, 30, 86_400),

  /**
   * Whether the metered provider may be used as a fallback at all.
   *
   * FALSE is a valid, safe production choice: with it off, an Arctic Shift
   * outage PAUSES ingestion instead of spending money. The API keeps serving
   * everything already in Postgres either way, so the cost of pausing is
   * staleness, never an error.
   */
  MINDCASE_FALLBACK_ENABLED: boolFromString(false),
  // A pre-existing fallback setting and key do not authorize spending.
  MINDCASE_SPENDING_APPROVED: boolFromString(false),

  // ── Budget guard ───────────────────────────────────────────────────────────
  // SAFETY LIMITS, NOT SPEND TARGETS. They exist so a bug cannot produce an
  // unbounded invoice. Crossing one pauses INGESTION only — the API, Discussion,
  // search and the summary keep serving from Postgres.

  /** Published price per returned row. Only used to estimate, never billed on. */
  MINDCASE_COST_PER_RESULT_USD: z.coerce.number().nonnegative().default(0.005),
  MINDCASE_MAX_ROWS_PER_HOUR: intEnv(2_000, 0, 1_000_000),
  MINDCASE_MAX_ROWS_PER_DAY: intEnv(10_000, 0, 10_000_000),
  MINDCASE_MAX_ESTIMATED_COST_PER_DAY_USD: z.coerce.number().nonnegative().default(50),

  // ── Reddit / market separation ─────────────────────────────────────────────
  //
  // MIGRATION FLAGS, NOT PERMANENT CONFIGURATION. Each one exists to make a
  // single switchover reversible without a deploy, and each defaults to the NEW
  // behaviour so a fresh environment is already on the target architecture. They
  // are meant to be deleted once the corresponding path has run unattended for a
  // while — a flag that outlives its migration is just an untested code path
  // kept alive forever.

  /**
   * Serve Top Tickers / Hot Tickers from `ticker_activity` instead of scanning
   * the association tables per request.
   *
   * Set to false to fall back to the raw GROUP BY, which is the ONLY correct
   * choice while the backfill is still running: aggregation rows do not exist
   * for history that has not been processed yet, and a half-filled bucket table
   * would report a real ranking with the old half of the window missing.
   */
  DISCUSSION_USE_AGGREGATIONS: boolFromString(true),
  /**
   * Minimum mentions in the current window before a ticker may be ranked hot.
   *
   * A floor is what keeps hotness from degenerating into "symbols that went
   * from one mention to three". Zero disables it, which is useful on a nearly
   * empty development database and wrong everywhere else.
   *
   * This is a LOWER BOUND on the window-scaled floor the summary computes (see
   * discussionSummary.minimumHotMentions) — raising it raises every window,
   * while the scaling keeps an hour and a month from sharing one threshold.
   */
  HOT_TICKERS_MIN_MENTIONS: intEnv(5, 0, 10_000),

  /**
   * Whether the API may enqueue market-data refresh jobs, and whether the
   * worker consumes them.
   *
   * Off, the system behaves exactly as it did before the queue existed: the
   * scheduled quote job refreshes its fixed symbol list and nothing else is
   * requested. Nothing breaks — reads still serve whatever snapshots exist.
   */
  MARKET_DATA_QUEUE_ENABLED: boolFromString(true),
  /**
   * Serve a stale snapshot immediately and refresh it in the background, rather
   * than making the reader wait for a provider round-trip.
   *
   * Off, a stale row is still served — it is simply not refreshed as a result of
   * having been read. The API NEVER blocks on Databento either way; this flag
   * only decides whether a read is allowed to schedule work.
   */
  MARKET_STALE_WHILE_REVALIDATE: boolFromString(true),
  /**
   * May a USER request (an API route) trigger a market-provider call directly?
   * Off: on-demand reads (option chains) answer from storage only, and every
   * Databento request is made by a worker. Data infrastructure, 2026-12-30.
   */
  MARKET_ON_DEMAND_EXTERNAL_FETCH: boolFromString(false),
  /**
   * Retention of the market-side tables. DRY RUN unless enabled: the daily
   * dataRetention job only counts what it would delete until this is true.
   */
  MARKET_RETENTION_ENABLED: boolFromString(false),
  /** Finished (DONE/FAILED) market_data_jobs rows older than this are removable. */
  MARKET_DATA_JOBS_RETENTION_DAYS: intEnv(14, 1, 3650),
  /** 1-minute candles older than this are removable (daily bars are kept). */
  MARKET_CANDLES_1M_RETENTION_DAYS: intEnv(30, 1, 3650),
  /** How often the retention job runs (dry run by default). */
  DATA_RETENTION_INTERVAL_HOURS: intEnv(24, 1, 168),
  /**
   * How old a stored quote may be before a read treats it as stale and asks for
   * a refresh. Not how old it may be before it stops being served — a stale
   * quote clearly labeled as stale beats an empty panel.
   */
  QUOTE_TTL_SECONDS: intEnv(30, 5, 86_400),
  /**
   * Volume-bearing snapshot TTL, separate because volume is cumulative and
   * therefore tolerable at a lower refresh rate than price.
   */
  VOLUME_TTL_SECONDS: intEnv(60, 5, 86_400),
  /**
   * Symbols per upstream request when the provider accepts several.
   *
   * 50 is a starting point, not a provider limit: the effective cap is whatever
   * the configured provider actually permits, and the worker clamps to it (see
   * workers/market/databentoWorker.ts).
   */
  MARKET_DATA_BATCH_SIZE: intEnv(50, 1, 500),
  /** WORKER: seconds between market-data queue drains. */
  MARKET_QUEUE_POLL_SECONDS: intEnv(20, 5, 3_600),
  /** How many jobs one drain may claim. Bounds a single run's provider spend. */
  MARKET_QUEUE_BATCH_LIMIT: intEnv(200, 1, 5_000),
  /**
   * RESOLUTION EVIDENCE FOR ACTIVE PREDICTIONS (jobs/acquirePredictionEvidence).
   *
   * When true the worker buys the 1-minute regular-session bars every active
   * YOLOPulse bet (championship bets included) needs to be resolved, whether
   * or not anybody opens a chart: one request per missing span, shared by every
   * symbol that is missing the same span, never twice for a covered minute.
   * OFF BY DEFAULT: turning it on is a spending decision with its own limit
   * below. Off, nothing changes: such bets stay PENDING_VERIFICATION until
   * their bars exist, and are never marked lost for want of data.
   */
  MARKET_PREDICTION_ACQUISITION_ENABLED: boolFromString(false),
  /** Most distinct instruments one run acquires for (soonest expiry first). */
  MARKET_PREDICTION_MAX_INSTRUMENTS: intEnv(50, 1, 1_000),
  /**
   * Spending limit, in symbol-minutes of 1-minute bars requested per UTC day
   * (one symbol for one regular-session minute = 1). Counted from this job's
   * own worker_runs rows, so a restart does not reset it. 0 buys nothing.
   * 20,000 ≈ 51 symbols for a full 390-minute session; see
   * docs/DATA_INFRASTRUCTURE.md for the cost estimate.
   */
  MARKET_PREDICTION_DAILY_MINUTE_BUDGET: intEnv(20_000, 0, 2_000_000),

  /**
   * Whether `prisma db seed` may insert DEVELOPMENT/DEMO content — fake users,
   * bets, portfolios, social posts and mock market data.
   *
   * Defaults to FALSE so a seed run against production only writes reference
   * data (the ticker catalog and the default competition definition). It is
   * additionally refused outright when NODE_ENV=production, see
   * `demoSeedAllowed` below — an accidental `SEED_DEMO_DATA=true` in a
   * production environment must not be able to publish fake bets.
   */
  SEED_DEMO_DATA: boolFromString(false),
});

/**
 * Production validates the connection settings up front, with exactly the rules
 * (and messages) every variable gets: missing or malformed, the process exits.
 *
 * It also FAILS CLOSED on the session secret for every process that serves
 * HTTP (SERVICE_ROLE api/all): unset falls back to the public dev value, and
 * that value is refused, so a deployment that forgot to set it does not sign
 * session cookies with a string anyone can read in this file. The worker serves
 * no sessions and does not need it (render.yaml does not give it one).
 */
const productionEnvSchema = envSchema
  .extend(connectionSchema)
  .superRefine((data, ctx) => {
    if (data.SERVICE_ROLE !== "worker" && data.APP_SESSION_SECRET === DEV_SESSION_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["APP_SESSION_SECRET"],
        message: "APP_SESSION_SECRET must be set to a unique secret in production",
      });
    }
  });

const parsed = (
  process.env.NODE_ENV === "production" ? productionEnvSchema : envSchema
).safeParse(process.env);

if (!parsed.success) {
  // Log only the field names / messages — never the values themselves.
  console.error(
    "❌ Invalid environment variables:",
    parsed.error.flatten().fieldErrors,
  );
  process.exit(1);
}

const data: z.infer<typeof envSchema> = parsed.data;

const {
  DATABASE_URL: databaseUrl,
  SUPABASE_URL: supabaseUrl,
  SUPABASE_SERVICE_ROLE_KEY: supabaseServiceRoleKey,
  ...settings
} = data;

const connection: Record<ConnectionEnvKey, string | undefined> = {
  DATABASE_URL: databaseUrl,
  SUPABASE_URL: supabaseUrl,
  SUPABASE_SERVICE_ROLE_KEY: supabaseServiceRoleKey,
};

/** Read a connection setting, failing loudly — and by name — when it is unset. */
function requireConnection(key: ConnectionEnvKey): string {
  const value = connection[key];
  if (value === undefined) {
    throw new Error(
      `${key} is not set. It is required by anything that reaches the database or Supabase; ` +
        "set it in the environment (or in .env for local development).",
    );
  }
  return value;
}

/** The connection settings that are not set, in declaration order. */
export function missingConnectionEnv(): ConnectionEnvKey[] {
  return CONNECTION_ENV_KEYS.filter((key) => connection[key] === undefined);
}

/**
 * Exit unless every connection setting is present.
 *
 * Called by the entrypoints — the API (via config/requireConnectionEnv.ts), the
 * worker, and every standalone job — so a process that WILL talk to the
 * database still refuses to start without its credentials, in every
 * environment, rather than failing at its first query. Library modules never
 * call it: importing them must stay possible without credentials.
 */
export function assertConnectionEnv(processLabel: string): void {
  const missing = missingConnectionEnv();
  if (missing.length === 0) return;
  // Names only — there are no values to leak, they are missing.
  console.error(
    `❌ [${processLabel}] Missing required environment variables: ${missing.join(", ")}`,
  );
  process.exit(1);
}

/**
 * Reddit OAuth is only "configured" when a real client id + secret + redirect
 * URI + user agent are all present AND the id/secret are not the shipped
 * placeholders. When false the OAuth routes are disabled but the app still runs.
 */
export const isRedditOAuthConfigured: boolean = Boolean(
  data.REDDIT_CLIENT_ID &&
    data.REDDIT_CLIENT_ID !== REDDIT_ID_PLACEHOLDER &&
    data.REDDIT_CLIENT_SECRET &&
    data.REDDIT_CLIENT_SECRET !== REDDIT_SECRET_PLACEHOLDER &&
    data.REDDIT_REDIRECT_URI &&
    data.REDDIT_USER_AGENT,
);

/**
 * Google OAuth is only "configured" when a real client id + secret are both
 * present AND are not the shipped placeholders. The redirect URI defaults to
 * <BACKEND_URL>/auth/google/callback when not explicitly set. When false the
 * OAuth routes are disabled (503) but the app still runs.
 */
export const isGoogleOAuthConfigured: boolean = Boolean(
  data.GOOGLE_CLIENT_ID &&
    data.GOOGLE_CLIENT_ID !== GOOGLE_ID_PLACEHOLDER &&
    data.GOOGLE_CLIENT_SECRET &&
    data.GOOGLE_CLIENT_SECRET !== GOOGLE_SECRET_PLACEHOLDER,
);

const FRONTEND_ORIGIN =
  data.FRONTEND_ORIGIN ?? data.FRONTEND_URL ?? "http://localhost:5173";

export const env = {
  ...settings,
  MINDCASE_FALLBACK_ENABLED: settings.MINDCASE_FALLBACK_ENABLED && settings.MINDCASE_SPENDING_APPROVED,
  // Connection settings are getters so that a missing one fails where it is
  // first USED, by name — not at import (outside production; see above).
  get DATABASE_URL(): string {
    return requireConnection("DATABASE_URL");
  },
  get SUPABASE_URL(): string {
    return requireConnection("SUPABASE_URL");
  },
  get SUPABASE_SERVICE_ROLE_KEY(): string {
    return requireConnection("SUPABASE_SERVICE_ROLE_KEY");
  },
  // Explicit value wins; otherwise the safe default for this NODE_ENV.
  LOG_LEVEL: data.LOG_LEVEL ?? defaultLogLevel(data.NODE_ENV),
  FRONTEND_ORIGIN,
  // One resolved value under both names, so no consumer has to know which
  // variable the operator happened to set.
  FRONTEND_URL: FRONTEND_ORIGIN,
  // Effective Google redirect URI: explicit value wins, else derive from the
  // backend URL so a minimal id+secret config still works out of the box.
  GOOGLE_REDIRECT_URI:
    data.GOOGLE_REDIRECT_URI ?? `${data.BACKEND_URL}/auth/google/callback`,
  // Canonical cache TTL: prefer the new name, fall back to the legacy alias,
  // default 600s. Code reads env.SOCIAL_CACHE_TTL_SECONDS.
  SOCIAL_CACHE_TTL_SECONDS:
    data.SOCIAL_DATA_CACHE_TTL_SECONDS ?? data.SOCIAL_CACHE_TTL_SECONDS ?? 600,
};

export const isProduction = env.NODE_ENV === "production";

/**
 * Whether premarket / after-hours / overnight are available at all.
 *
 * Read this instead of `env.ENABLE_EXTENDED_HOURS` so every consumer shares one
 * name, and so the flag can later gain extra conditions (a license check, say)
 * in exactly one place.
 */
export const extendedHoursEnabled: boolean = env.ENABLE_EXTENDED_HOURS;

/**
 * Demo/development seed content may only be written when it was explicitly
 * asked for AND this is not production. Two independent conditions on purpose:
 * a stray SEED_DEMO_DATA=true in a production environment must never be able to
 * insert fake users, bets or mock quotes.
 */
export const demoSeedAllowed: boolean = env.SEED_DEMO_DATA && !isProduction;

export type Env = typeof env;
