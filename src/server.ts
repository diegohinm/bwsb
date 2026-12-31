// FIRST: refuse to start without DATABASE_URL / SUPABASE_* — before any import
// below reads them while loading.
import "./config/requireConnectionEnv.js";
// SECOND: console.* becomes structured JSON (lib/logger.ts) for everything below.
import "./lib/installLogging.js";

import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";

import { env, isRedditOAuthConfigured } from "./config/env.js";
import { corsOptions } from "./config/cors.js";
import { helmetOptions } from "./config/securityHeaders.js";
import { trustProxy } from "./config/trustProxy.js";
import { noStore } from "./middleware/noStore.js";
import { BRANDING } from "./config/branding.js";
import { describeBuildInfo } from "./lib/buildInfo.js";
import { SERVICE_ROLE, providerCallsAllowed } from "./config/serviceRole.js";
import { getSocialProviderStatus } from "./services/social/index.js";
import { verifyEmailTransport } from "./services/email/email.service.js";
import { closeSessionPool, sessionMiddleware } from "./lib/sessionStore.js";
import {
  connectPrismaAtBoot,
  prisma,
  prismaPool,
  registerPrismaShutdown,
  registerProcessSafetyNet,
} from "./lib/prisma.js";
import { describePrismaPool } from "./config/databasePool.js";
import { closeHttpServer } from "./lib/httpShutdown.js";
import { optionalAuth } from "./middleware/optionalAuth.js";
import { healthProbeRouter, healthRouter } from "./routes/health.routes.js";
import { versionRouter } from "./routes/version.routes.js";
import {
  internalRuntimeConfigRouter,
  runtimeConfigRouter,
} from "./routes/runtimeConfig.routes.js";
import { describeRedditCommunities } from "./config/redditCommunities.js";
import { authRouter } from "./routes/auth.routes.js";
import {
  redditVerificationRouter,
  adminRedditVerificationRouter,
} from "./routes/redditVerification.routes.js";
import { tickersRouter } from "./routes/tickers.routes.js";
import { trendsRouter } from "./routes/trends.routes.js";
import { signalsRouter } from "./routes/signals.routes.js";
import { betsRouter } from "./routes/bets.routes.js";
import { backtestsRouter } from "./routes/backtests.routes.js";
import { alertsRouter } from "./routes/alerts.routes.js";
import { screenerRouter } from "./routes/screener.routes.js";
import { researchRouter } from "./routes/research.routes.js";
import { searchRouter } from "./routes/search.routes.js";
import { pulseRouter } from "./routes/pulse.routes.js";
import { wsbRouter } from "./routes/wsb.routes.js";
import { arenaRouter } from "./routes/arena.routes.js";
import { yoloArenaRouter } from "./routes/yoloArena.routes.js";
import { calendarRouter } from "./routes/calendar.routes.js";
import { discussionRouter } from "./routes/discussion.routes.js";
import { dashboardRouter } from "./routes/dashboard.routes.js";
import { marketDataRouter } from "./routes/marketData.routes.js";
import { productRouter } from "./routes/product.routes.js";
import { personalRouter } from "./routes/personal.routes.js";
import { meAccountRouter } from "./routes/meAccount.routes.js";
import { internalRedditRouter } from "./routes/internalReddit.routes.js";
import { dataPipelineHealthRouter } from "./routes/dataPipelineHealth.routes.js";
import { startCacheVersionPolling } from "./services/cache/cacheVersions.js";
import { onSchemaCompatible, prismaSchemaQuery, startSchemaGate } from "./lib/schemaGate.js";
import { schemaGateMiddleware } from "./middleware/schemaGate.js";
import { internalRedditEventsRouter } from "./routes/internalRedditEvents.routes.js";
import { community } from "./community/routes.js";
import { attachDiscussionSocket } from "./realtime/discussionSocket.js";
import { discussionSource } from "./realtime/discussionSource.js";
import { notFound } from "./middleware/notFound.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { requestLogging } from "./middleware/requestLogging.js";

/**
 * YOLOPulse API server (bwsb-api).
 *
 * ONE OF TWO PROCESSES. This one serves HTTP and reads the DATABASE ONLY —
 * pulse, ticker strip, quotes and movers are all worker-written snapshots, so a
 * user request never triggers a Mindcase or Databento call. Ingestion lives in
 * src/worker.ts (npm run worker) and is the only process holding provider keys.
 */
const app = express();

// Behind Render's proxy in production: trust exactly that hop (never `true`) so
// Secure cookies work and req.ip — the rate-limit key — is the real client.
// See config/trustProxy.ts.
app.set("trust proxy", trustProxy);

// Request ID + JSON access log, FIRST so that every request is logged and
// correlated — including those rejected by CORS, session or auth middleware.
// Never logs headers, cookies, query strings or bodies (see the module).
app.use(requestLogging());

// Security headers (helmet defaults + a CSP for a JSON API).
app.use(helmet(helmetOptions));

// Allow the frontend origin only, and permit cookies for that origin only.
app.use(cors(corsOptions));

// Body parsing.
app.use(express.json());

// Cookie parsing — required before optionalAuth reads the yt_session cookie.
app.use(cookieParser());

// Liveness (/health) and readiness (/health/ready) BEFORE the session store and
// optionalAuth: a probe carrying a session cookie must not wait on a session
// lookup in Postgres, or a slow database would make liveness slow or fail.
app.use(healthProbeRouter);

// Application routes answer 503 at once while the database schema is known to
// be incompatible with this build (lib/schemaGate.ts) instead of reaching a
// query that cannot succeed. /health stays 503 until the schema is verified;
// /version stays available for diagnosis.
app.use(["/api", "/auth"], schemaGateMiddleware);

// Legacy express-session (PostgreSQL-backed) — retained only for the optional/
// future Reddit OAuth handshake (req.session.oauthState / userId).
app.use(sessionMiddleware);

// Best-effort auth: attaches req.user when a valid session exists, but never
// blocks anonymous/public requests.
app.use(optionalAuth);

// Routes. healthRouter here serves /health/metrics (its ADMIN_EMAILS path needs
// req.user); its probes were already answered by healthProbeRouter above.
app.use(healthRouter);
// Public build metadata (GET /version, no auth, never cached).
app.use(versionRouter);
// Root-mounted: the worker asks for /internal/runtime-config, authenticated by
// the shared worker secret. Public config is mounted under /api below.
app.use(internalRuntimeConfigRouter);
app.use("/auth", noStore, authRouter);
app.use("/api", runtimeConfigRouter);
app.use("/api", tickersRouter);
app.use("/api", trendsRouter);
app.use("/api", signalsRouter);
app.use("/api", betsRouter);
app.use("/api", backtestsRouter);
app.use("/api", alertsRouter);
app.use("/api", screenerRouter);
app.use("/api", researchRouter);
app.use("/api", searchRouter);
// Public cross-subreddit Pulse (social data provider, no auth).
app.use("/api", pulseRouter);
// Public WSB workspace: portfolio snapshots + banbets. Reads the database only;
// /wsb/banbets/me applies requireAuth inside the router.
app.use("/api", wsbRouter);
// Public Arena rankings (read-only, no auth). /arena/me applies requireAuth
// inside the router.
// Mounted BEFORE arenaRouter: the Arena leaderboard is the prediction
// contest now, and the ticker tables it kept are the only thing left behind.
app.use("/api/community",noStore,community);
app.use("/api", yoloArenaRouter);
app.use("/api", arenaRouter);
// Public earnings calendar (read-only, no auth). /calendar/me/earnings and the
// preference endpoints apply requireAuth inside the router.
app.use("/api", calendarRouter);
// Public realtime Reddit discussion feed (REST snapshot + SSE fallback). The
// WebSocket transport is attached to the HTTP server below.
app.use("/api", discussionRouter);
app.use("/api", dashboardRouter);
// Public market data (equities / options; license-gated, no auth). Extended
// hours are served only when ENABLE_EXTENDED_HOURS is on — off by default,
// in which case this is the US regular session (09:30-16:00 ET) only.
app.use("/api", marketDataRouter);
app.use("/api", productRouter);
// Optional Reddit username verification (requireAuth applied inside the router).
app.use("/api", redditVerificationRouter);
// Admin review endpoints (x-admin-secret applied inside the router).
app.use("/admin", adminRedditVerificationRouter);
// Internal Reddit provider diagnostics (x-admin-secret applied inside).
app.use("/api", internalRedditRouter);
// Data Pipeline Health (requireInternalOrAdmin applied inside). Operator-only.
app.use("/api", dataPipelineHealthRouter);
// Service-to-service realtime bridge from the ingestion worker. Guarded by a
// shared secret inside the router; deliberately NOT in the CORS allowlist —
// no browser should ever reach it.
app.use("/api", internalRedditEventsRouter);
// Protected personal features (requireAuth applied inside the router). Mounted
// after the public routers so public routes are handled without auth.
app.use("/api", personalRouter);
// Authenticated self-service: the caller's own portfolio summary and account
// updates. requireAuth is applied inside the router, for every route.
app.use("/api", meAccountRouter);

// 404 + error handling (must come last).
app.use(notFound);
app.use(errorHandler);

// Open the database pool now instead of on the first request (usually the
// deploy's /health/ready probe, which would otherwise pay the whole connection
// setup). It never delays the port and never rejects — see lib/prisma.ts.
void connectPrismaAtBoot();

// SCHEMA GATE: verify the database has every migration and object this build
// needs before /health reports healthy (lib/schemaGate.ts). Read-only, never
// migrates. Retried until compatible, so applying the migrations to a running
// incompatible deploy makes it ready without a restart.
void startSchemaGate({
  db: prismaSchemaQuery(prisma),
  requireHistory: env.NODE_ENV === "production",
  label: "api",
});

// Cross-process cache invalidation: workers bump cache_versions after writing
// snapshots; the API polls it and drops the affected response-cache namespaces.
// Only once the schema is verified: cache_versions is one of the tables an
// older schema lacks, and polling it would fail every interval.
if (SERVICE_ROLE !== "worker") onSchemaCompatible(() => startCacheVersionPolling());

// 0.0.0.0, not the default loopback: a container's health check and its load
// balancer reach the process from outside its own network namespace, so binding
// to 127.0.0.1 makes a perfectly healthy service look dead.
const server = app.listen(env.PORT, "0.0.0.0", () => {
  console.log(
    `[API] Started — ${BRANDING.productName} (${BRANDING.backendName}) on port ${env.PORT}, ` +
      `host 0.0.0.0, role=${SERVICE_ROLE}`,
  );
  console.log(`[API] Version: ${describeBuildInfo()}`);
  console.log(describePrismaPool(SERVICE_ROLE, prismaPool.effective));
  console.log(`[API] CORS origin: ${env.FRONTEND_ORIGIN}`);
  // THE SINGLE SOURCE OF TRUTH, stated at boot. Everything downstream — the
  // worker's Mindcase scope and the frontend's community list — derives from
  // this line, so it is the first thing to check when any of them disagree.
  console.log(describeRedditCommunities());
  console.log(
    `Reddit OAuth: ${
      isRedditOAuthConfigured ? "configured" : "NOT configured (email auth only)"
    }`,
  );
  console.log(
    providerCallsAllowed
      ? "Data: reads DB snapshots; provider calls are ALLOWED in this process (SERVICE_ROLE=all — dev). Run `npm run dev:worker` for ingestion."
      : "Data: reads DB snapshots only — Mindcase/Databento calls are blocked in this process. Ingestion runs in bwsb-worker.",
  );
  // Two boot diagnostics. Both are deliberately fire-and-forget — neither is
  // allowed to delay the port from accepting traffic — but both carry their own
  // catch. A `void x()` or a bare `.then()` here leaves a rejected promise with
  // no handler, and `getSocialProviderStatus` reads the database, so a pooler
  // shortage at boot would surface as an unexplained "unhandled rejection".
  verifyEmailTransport().catch((err: unknown) =>
    console.error(
      "[API] SMTP verification failed:",
      err instanceof Error ? err.message : err,
    ),
  );

  getSocialProviderStatus()
    .then((social) => {
      console.log(
        `Configured social provider: ${social.provider} (${social.status})${
          social.message ? ` — ${social.message}` : ""
        }`,
      );
    })
    .catch((err: unknown) =>
      console.error(
        "[API] could not read social provider status:",
        err instanceof Error ? err.message : err,
      ),
    );
});

// Realtime Discussion feed shares this HTTP server rather than opening a second
// port: one origin, one TLS certificate, and the existing CORS/proxy setup
// applies unchanged.
const discussionWss = attachDiscussionSocket(server);

// A net under the process, not a substitute for handling promises: every known
// async call above has its own catch, so this firing means a new bug.
registerProcessSafetyNet("API");

// Shutdown budget. compose.yaml gives the api 20s (stop_grace_period) and
// Render 30s before SIGKILL: requests get 10s to finish, the whole sequence 15s.
const API_DRAIN_MS = 10_000;
const API_SHUTDOWN_TIMEOUT_MS = 15_000;

// On SIGTERM/SIGINT (a Render redeploy, a local Ctrl-C): stop accepting new
// connections, let in-flight requests finish, then release the Prisma pool.
registerPrismaShutdown(
  "api",
  async () => {
    discussionSource.stop();
    for (const client of discussionWss.clients) client.close(1001, "Server shutting down");
    discussionWss.close();
    // SSE streams and WebSockets never end on their own; after the drain window
    // they are cut so the server can close (clients reconnect elsewhere).
    await closeHttpServer(server, {
      drainMs: API_DRAIN_MS,
      onForce: () => {
        for (const client of discussionWss.clients) client.terminate();
      },
    });
    // The session store keeps its own pg pool, so it holds pooler slots that
    // Prisma's disconnect does not release. Closed here, after the server has
    // stopped accepting requests that might still need a session.
    await closeSessionPool();
  },
  { timeoutMs: API_SHUTDOWN_TIMEOUT_MS },
);
