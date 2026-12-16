import type { NextFunction, Request, Response } from "express";

/**
 * Minimal in-memory fixed-window rate limiter, keyed by client IP + route. Good
 * enough to blunt brute-force / email-bombing on auth endpoints and abuse of
 * expensive endpoints in a single instance. For multi-instance production, swap
 * for a shared store.
 *
 * The client IP is `req.ip`, which is only the REAL client behind Render's
 * proxy because server.ts sets `trust proxy` to the proxy hop count (see
 * config/trustProxy.ts). Never `true`: that would key on the left-most
 * X-Forwarded-For entry, which the client writes itself, so every request
 * could claim a fresh bucket.
 *
 * Only sensitive and expensive endpoints carry a limiter. The read endpoints
 * the frontend polls (pulse, quotes, ticker strip, discussion) have none, so
 * legitimate polling can never be throttled into failure.
 */
interface Bucket {
  count: number;
  resetAt: number;
}

export function rateLimit(options: {
  windowMs: number;
  max: number;
  key?: string;
}) {
  const { windowMs, max, key = "rl" } = options;
  const buckets = new Map<string, Bucket>();
  let nextSweepAt = Date.now() + windowMs;

  return function rateLimiter(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const bucketKey = `${key}:${ip}`;
    const now = Date.now();

    // Drop expired buckets once per window. Without this every distinct IP
    // that ever called stays in memory for the life of the process.
    if (now >= nextSweepAt) {
      for (const [k, bucket] of buckets) {
        if (now >= bucket.resetAt) buckets.delete(k);
      }
      nextSweepAt = now + windowMs;
    }

    const existing = buckets.get(bucketKey);
    if (!existing || now >= existing.resetAt) {
      buckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    if (existing.count >= max) {
      const retryAfter = Math.ceil((existing.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({ error: "Too many requests. Please try again later." });
      return;
    }

    existing.count += 1;
    next();
  };
}
