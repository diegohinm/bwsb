import { backoffDelayMs, isRetryableAfterAmbiguousFailure } from "../../lib/backoff.js";
import { assertJobLeaseHeld, leaseAwareSignal, sleepUnderLease } from "../../lib/leaseFence.js";
import { RedditProviderError, sanitizeText } from "./providerErrors.js";
import type { RedditProviderName } from "./types.js";

/**
 * The one HTTP path both Reddit providers use.
 *
 * Everything a metered upstream needs is here so neither provider has to
 * re-invent it: a per-attempt abort timeout, `Retry-After`-aware 429 handling,
 * exponential backoff with jitter on 5xx/network errors, and classification of
 * the result into a typed `RedditProviderError`.
 *
 * LEASE FENCE: inside an exclusive worker job every attempt — the first and
 * each retry — first checks the job still holds its lease, the request carries
 * the lease signal (so losing it cancels the request in flight), and backoff
 * waits end the moment it is lost. A run that lost its lease never sends
 * another request the new holder will send too (lib/leaseFence.ts).
 *
 * IDEMPOTENCY: a 5xx, a timeout or a network error after a POST is ambiguous —
 * Mindcase may already have created (and will bill) the job — so those are
 * retried only for idempotent requests (GET, or `idempotent: true`). A 429 is
 * retried for every method: the upstream refused it, nothing was done.
 *
 * LOGGING RULE: only the method, the redacted URL and the status are ever
 * logged. Authorization headers and query-string credentials never are.
 */

/**
 * Cap on the exponential part of one backoff, and on a `Retry-After` wait. The
 * jitter on top of a backoff adds at most a quarter more.
 */
const MAX_BACKOFF_MS = 30_000;
/** Upper bound on how much of an error body is kept for diagnosis. */
const MAX_ERROR_BODY_CHARS = 4_000;

export interface RequestJsonOptions {
  provider: RedditProviderName;
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  /** Abort a single attempt after this long. */
  timeoutMs: number;
  /** Retries AFTER the first attempt. 0 means "try once". */
  maxRetries: number;
  /** Base delay for the exponential backoff ladder. */
  retryDelayMs: number;
  /** Human label used in log lines, e.g. "posts search". */
  label?: string;
  /**
   * Safe to repeat after an ambiguous failure (timeout/network/5xx)? Defaults
   * to true for GET and false for POST — a POST that starts a billable job must
   * not be sent twice because an answer got lost.
   */
  idempotent?: boolean;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Hide anything credential-shaped in a URL before it reaches a log line. */
export function redactUrl(value: string): string {
  try {
    const parsed = new URL(value);
    for (const key of parsed.searchParams.keys()) {
      if (/key|token|secret|auth|password/i.test(key)) {
        parsed.searchParams.set(key, "***");
      }
    }
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return value.replace(/([?&](?:api[_-]?key|token|secret)=)[^&]+/gi, "$1***");
  }
}

/**
 * Read an error response's body without ever letting it break the error path.
 *
 * A rejected request is exactly when the body matters most — a 422 says which
 * field it disliked — but the body may be empty, truncated, HTML, or already
 * consumed. Every one of those returns `undefined` rather than throwing over
 * the top of the real HTTP error.
 */
async function readErrorBody(response: Response): Promise<unknown> {
  try {
    const raw = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
    if (raw.trim().length === 0) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  } catch {
    return undefined;
  }
}

/** Longest upstream reason appended to a 5xx message (cursor messages cap at 500). */
const MAX_SERVER_REASON_CHARS = 160;

/**
 * A short, single-line, credential-free reason from a 5xx body — or null.
 *
 * WHY. The Arctic Shift cursors recorded only `GET <url> -> 500` for days
 * (2026-12-21/22, 47 and 85 consecutive failures) and the body was never read,
 * so nothing stored could tell an upstream outage from a request the archive
 * refuses to serve. A JSON `error`/`message`/`detail` string is used as is;
 * anything else is reduced to its text (HTML tags dropped). Credential-shaped
 * fragments are masked. Pure — exported for tests.
 */
export function serverErrorReason(body: unknown): string | null {
  let text: string | null = null;
  if (typeof body === "string") text = body;
  else if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const field = [record.error, record.message, record.detail].find(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    text = field ?? (Object.keys(record).length > 0 ? JSON.stringify(body) : null);
  }
  if (!text) return null;
  const clean = text
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    .replace(/((?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, "$1***")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  return clean.length > MAX_SERVER_REASON_CHARS ? clean.slice(0, MAX_SERVER_REASON_CHARS) + "…" : clean;
}

/**
 * 2s → 4s → 8s … (capped), based on the caller's configured base delay, plus up
 * to 25% jitter so jobs that failed together do not retry together.
 */
function backoffMs(base: number, attempt: number): number {
  return backoffDelayMs(attempt, { baseMs: base, maxMs: MAX_BACKOFF_MS });
}

/**
 * `Retry-After` in seconds, from either supported form (delta-seconds or an
 * HTTP-date). Undefined when the header is absent or unparseable.
 *
 * Kept UNCLAMPED: callers that sleep clamp it themselves, while the Arctic
 * Shift worker persists the real value — an upstream asking for ten minutes
 * means ten minutes, not thirty seconds.
 */
export function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, (date - Date.now()) / 1000);
  return undefined;
}

/**
 * How long to wait after a 429. Prefers `Retry-After` and falls back to
 * exponential backoff. Always clamped, so a hostile or odd header can never
 * park the worker for minutes.
 */
function retryAfterMs(header: string | null, base: number, attempt: number): number {
  const seconds = parseRetryAfterSeconds(header);
  if (seconds !== undefined) return Math.min(MAX_BACKOFF_MS, seconds * 1000);
  return backoffMs(base, attempt);
}

/**
 * Perform a JSON request with retries, returning the parsed body.
 *
 * Throws `RedditProviderError` with the kind that matches what went wrong:
 *   429                        → rate_limit  (retried, then thrown)
 *   5xx                        → server      (retried if idempotent, then thrown)
 *   abort                      → timeout     (retried if idempotent, then thrown)
 *   fetch rejection            → network     (retried if idempotent, then thrown)
 *   422                        → upstream_validation (NOT retried; body attached)
 *   other 4xx                  → client      (NOT retried — our request is wrong)
 *   unparseable body           → invalid_response
 */
export async function requestJson<T>(options: RequestJsonOptions): Promise<T> {
  const {
    provider,
    url,
    method = "GET",
    headers = {},
    body,
    timeoutMs,
    maxRetries,
    retryDelayMs,
    label,
  } = options;
  const retryAmbiguous = isRetryableAfterAmbiguousFailure(method, options.idempotent);

  const where = label ? `${label} ` : "";
  const safeUrl = redactUrl(url);
  let lastError: RedditProviderError | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    // Every attempt, not just the first: the lease may have been lost during
    // the previous attempt or its backoff.
    assertJobLeaseHeld();
    const isLastAttempt = attempt === maxRetries;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        method,
        signal: leaseAwareSignal(controller.signal),
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

      if (response.status === 429) {
        console.warn(
          `[${providerLabel(provider)}] Rate limited status=429 retry=${attempt + 1} ${where}url=${safeUrl}`,
        );
        const retryAfterSeconds = parseRetryAfterSeconds(
          response.headers.get("retry-after"),
        );
        lastError = new RedditProviderError(
          provider,
          "rate_limit",
          `${method} ${safeUrl} -> 429`,
          429,
          retryAfterSeconds !== undefined ? { retryAfterSeconds } : {},
        );
        if (isLastAttempt) throw lastError;
        await sleepUnderLease(retryAfterMs(response.headers.get("retry-after"), retryDelayMs, attempt));
        continue;
      }

      if (response.status >= 500) {
        // The reason travels in the message so the ingestion cursor (which
        // stores only the message) can say WHY the upstream failed.
        const details = await readErrorBody(response);
        const reason = serverErrorReason(details);
        lastError = new RedditProviderError(
          provider,
          "server",
          `${method} ${safeUrl} -> ${response.status}` + (reason ? ` (upstream: ${reason})` : ""),
          response.status,
          details !== undefined ? { details } : {},
        );
        if (isLastAttempt || !retryAmbiguous) throw lastError;
        await sleepUnderLease(backoffMs(retryDelayMs, attempt));
        continue;
      }

      if (!response.ok) {
        // 4xx: our request is the problem. Retrying — here or on another
        // provider — would fail identically, so fail fast and loudly.
        //
        // The body is attached (never logged here) so the caller can turn
        // "422" into "which field the upstream refused".
        throw new RedditProviderError(
          provider,
          response.status === 422 ? "upstream_validation" : "client",
          `${method} ${safeUrl} -> ${response.status}`,
          response.status,
          { details: await readErrorBody(response) },
        );
      }

      try {
        return (await response.json()) as T;
      } catch {
        throw new RedditProviderError(
          provider,
          "invalid_response",
          `${method} ${safeUrl} returned a body that is not valid JSON`,
        );
      }
    } catch (error) {
      // Lost lease first: a request it cancelled is not a "timeout" to retry,
      // and a backoff it cut short is not a failure to classify.
      assertJobLeaseHeld();
      if (error instanceof RedditProviderError) {
        // `client`, `upstream_validation` and `invalid_response` are final; the
        // retryable kinds were already re-thrown above on the last attempt.
        if (
          error.kind === "client" ||
          error.kind === "upstream_validation" ||
          error.kind === "invalid_response"
        ) {
          throw error;
        }
        // Only a `server` error thrown above for a non-idempotent request, or
        // the final attempt of a retryable kind, reaches this point.
        lastError = error;
        if (isLastAttempt || !retryAmbiguous) throw error;
        continue;
      }

      const aborted =
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError");
      lastError = new RedditProviderError(
        provider,
        aborted ? "timeout" : "network",
        aborted
          ? `${method} ${safeUrl} timed out after ${timeoutMs}ms`
          : `${method} ${safeUrl} failed: ${describeNetworkError(error)}`,
      );
      if (isLastAttempt || !retryAmbiguous) throw lastError;
      await sleepUnderLease(backoffMs(retryDelayMs, attempt));
    } finally {
      clearTimeout(timer);
    }
  }

  throw (
    lastError ??
    new RedditProviderError(provider, "network", `${method} ${safeUrl} failed`)
  );
}

/** `mindcase` → `MindcaseProvider`, for log prefixes. */
function providerLabel(provider: RedditProviderName): string {
  switch (provider) {
    case "mindcase":
      return "MindcaseProvider";
    case "arctic_shift":
      return "ArcticShiftProvider";
    default:
      return `RedditSource:${provider}`;
  }
}

/**
 * The REAL reason a fetch failed. Node's fetch throws `TypeError: fetch failed`
 * and hides the cause (ECONNRESET, ENOTFOUND, "redirect count exceeded", a TLS
 * error) on `error.cause`; storing only the outer message is how a 301 redirect
 * loop and a DNS failure both read "fetch failed" on the ingestion cursor.
 * Secret-free: messages and codes only, sanitized, never headers or bodies.
 * Pure — exported for tests.
 */
export function describeNetworkError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code;
      const text = `${current.message}${typeof code === "string" && !current.message.includes(code) ? ` [${code}]` : ""}`;
      if (text && !parts.includes(text)) parts.push(text);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  const joined = parts.length > 0 ? parts.join(" <- cause: ") : String(error);
  return sanitizeText(joined).slice(0, 400);
}
