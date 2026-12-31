// FIRST: refuse to start without DATABASE_URL / SUPABASE_* — before any import
// below reads them while loading.
import "./config/requireConnectionEnv.js";
// SECOND: console.* becomes structured JSON (lib/logger.ts) for everything below.
import "./lib/installLogging.js";

import { createApp } from "./app.js";

import { env, isRedditOAuthConfigured } from "./config/env.js";
import { BRANDING } from "./config/branding.js";
import { describeBuildInfo } from "./lib/buildInfo.js";
import { SERVICE_ROLE, providerCallsAllowed } from "./config/serviceRole.js";
import { getSocialProviderStatus } from "./services/social/index.js";
import { verifyEmailTransport } from "./services/email/email.service.js";
import { closeSessionPool } from "./lib/sessionStore.js";
import {
  connectPrismaAtBoot,
  prisma,
  prismaPool,
  registerPrismaShutdown,
  registerProcessSafetyNet,
} from "./lib/prisma.js";
import { describePrismaPool } from "./config/databasePool.js";
import { closeHttpServer } from "./lib/httpShutdown.js";
import { describeRedditCommunities } from "./config/redditCommunities.js";
import { describeRedditContentPolicy, getRedditContentPolicy } from "./config/redditContentPolicy.js";
import { startCacheVersionPolling } from "./services/cache/cacheVersions.js";
import { onSchemaCompatible, prismaSchemaQuery, startSchemaGate } from "./lib/schemaGate.js";
import { attachDiscussionSocket } from "./realtime/discussionSocket.js";
import { discussionSource } from "./realtime/discussionSource.js";

/**
 * YOLOPulse API server (bwsb-api).
 *
 * ONE OF TWO PROCESSES. This one serves HTTP and reads the DATABASE ONLY —
 * pulse, ticker strip, quotes and movers are all worker-written snapshots, so a
 * user request never triggers a Mindcase or Databento call. Ingestion lives in
 * src/worker.ts (npm run worker) and is the only process holding provider keys.
 */
// REDDIT CONTENT POLICY, validated before anything is served: an invalid
// display mode, a FULL mode without its explicit flag, or enforcement switched
// off in production stops the process here instead of on the first request.
const redditContentPolicy = getRedditContentPolicy();

const app = createApp();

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
  console.log(describeRedditContentPolicy(redditContentPolicy));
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
