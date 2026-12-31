import express, { type Express } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";

import { corsOptions } from "./config/cors.js";
import { helmetOptions } from "./config/securityHeaders.js";
import { trustProxy } from "./config/trustProxy.js";
import { noStore } from "./middleware/noStore.js";
import { sessionMiddleware } from "./lib/sessionStore.js";
import { optionalAuth } from "./middleware/optionalAuth.js";
import { healthProbeRouter, healthRouter } from "./routes/health.routes.js";
import { versionRouter } from "./routes/version.routes.js";
import {
  internalRuntimeConfigRouter,
  runtimeConfigRouter,
} from "./routes/runtimeConfig.routes.js";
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
import { schemaGateMiddleware } from "./middleware/schemaGate.js";
import { internalRedditEventsRouter } from "./routes/internalRedditEvents.routes.js";
import { community } from "./community/routes.js";
import { notFound } from "./middleware/notFound.js";
import { errorHandler } from "./middleware/errorHandler.js";
import { requestLogging } from "./middleware/requestLogging.js";

/**
 * The HTTP application: middleware and routes, in order, and nothing else.
 *
 * Built here rather than in server.ts so a test can serve EXACTLY the
 * production route table (the Reddit content-exposure crawler does) without
 * opening the port, the schema gate, cache polling or the WebSocket — those
 * process concerns stay in server.ts. No side effect on import.
 */
export function createApp(): Express {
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

  return app;
}
