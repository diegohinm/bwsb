/**
 * Retry delay and retry eligibility, shared by every outbound client.
 *
 * TWO RULES, both about not making an outage worse:
 *
 *   1. Delays grow exponentially AND carry jitter. Several jobs (or two worker
 *      instances during a deploy) that failed together must not come back
 *      together and hit a recovering upstream in lock-step.
 *   2. Only IDEMPOTENT requests are retried after an ambiguous failure (a
 *      timeout, a dropped connection, a 5xx). For a POST that creates a billable
 *      job, "no answer" does not mean "not done" — a retry can buy the same rows
 *      twice. A 429 is different: the upstream refused the request, so nothing
 *      was done and repeating it is safe for any method.
 */

export interface BackoffOptions {
  /** Delay before the first retry; doubles on each attempt. */
  baseMs: number;
  /** Upper bound on the exponential part of one delay. */
  maxMs: number;
  /** Share of the exponential delay added as random jitter (0..1). */
  jitterRatio?: number;
  /** Injectable for tests; defaults to Math.random. */
  random?: () => number;
}

/**
 * Delay before retry number `attempt` (0 = the first retry):
 * `min(maxMs, baseMs × 2^attempt)` plus up to `jitterRatio` of that again.
 *
 * Additive jitter keeps the documented ladder as the MINIMUM wait (2s → 4s → 8s
 * stays at least that), so a provider's rate limit is never undercut.
 */
export function backoffDelayMs(attempt: number, options: BackoffOptions): number {
  const { baseMs, maxMs, jitterRatio = 0.25, random = Math.random } = options;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(exponential + exponential * jitterRatio * random());
}

/**
 * May a request be repeated after an ambiguous failure (timeout, network error,
 * 5xx)? GET/HEAD/OPTIONS/PUT/DELETE are idempotent by HTTP semantics; POST and
 * PATCH are not unless the caller knows the endpoint is a read (`idempotent`).
 */
export function isRetryableAfterAmbiguousFailure(
  method: string,
  idempotent?: boolean,
): boolean {
  if (idempotent !== undefined) return idempotent;
  return !["POST", "PATCH"].includes(method.toUpperCase());
}
