import type { Server } from "node:http";

/**
 * Stop an HTTP server within a bounded time.
 *
 * `server.close()` alone stops accepting connections but then waits for EVERY
 * open one to end. The Discussion feed keeps Server-Sent-Events responses (and
 * WebSockets) open indefinitely, so on its own it never resolves and the
 * process is SIGKILLed at the end of the platform's grace period.
 *
 * Sequence:
 *   1. stop accepting connections and close idle keep-alive sockets at once;
 *   2. give in-flight requests `drainMs` to finish normally;
 *   3. then call `onForce` (e.g. terminate WebSockets) and close every remaining
 *      connection — long-lived streams reconnect to the new instance.
 *
 * Never rejects: a server that was not listening is simply "closed".
 */
export async function closeHttpServer(
  server: Server,
  options: { drainMs: number; onForce?: () => void },
): Promise<void> {
  if (!server.listening) return;

  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      try {
        options.onForce?.();
      } catch (err) {
        console.error(
          "[http] error while forcing connections closed:",
          err instanceof Error ? err.message : err,
        );
      }
      server.closeAllConnections();
    }, options.drainMs);
    force.unref?.();

    server.close(() => {
      clearTimeout(force);
      resolve();
    });
    // Keep-alive sockets with no request in flight carry nothing to drain.
    server.closeIdleConnections();
  });
}
