import { installConsoleBridge } from "./logger.js";

/**
 * Side-effect import for the long-running entrypoints (src/server.ts,
 * src/worker.ts): from this point on, console.* in this process writes the
 * structured JSON lines of lib/logger.ts.
 *
 * Imported right after config/requireConnectionEnv.js, so it runs before any
 * other module is loaded and their import-time messages are JSON too. A
 * missing or invalid environment variable is still reported in plain text:
 * the logger itself depends on a valid environment (LOG_LEVEL, SERVICE_ROLE).
 */
installConsoleBridge();
