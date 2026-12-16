import { timingSafeEqual } from "node:crypto";

/**
 * Constant-time string comparison for shared secrets (worker secret, admin
 * secret). A naive `===` returns at the first differing byte, which leaks the
 * secret one byte at a time to anyone who can time the response.
 *
 * timingSafeEqual throws on a length mismatch, which would itself be a timing
 * signal — lengths are compared first and a comparison still runs.
 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}
