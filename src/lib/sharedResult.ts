/**
 * Share one async computation between callers and reuse its result briefly.
 *
 * For public diagnostic endpoints that fan out into several database reads
 * (GET /api/ingestion/status): concurrent callers wait on the computation
 * already in flight, and a finished result is reused for `ttlMs`, so a burst of
 * requests costs one set of queries instead of one set per request — the API's
 * pool is three connections. The same idea as the /health/ready probe.
 *
 * A failure is never cached: the next caller tries again.
 */
export function sharedResult<T>(
  compute: () => Promise<T>,
  ttlMs: number,
  now: () => number = Date.now,
): () => Promise<T> {
  let last: { at: number; value: T } | undefined;
  let inFlight: Promise<T> | undefined;

  return () => {
    if (last && now() - last.at < ttlMs) return Promise.resolve(last.value);
    inFlight ??= compute().then(
      (value) => {
        last = { at: now(), value };
        inFlight = undefined;
        return value;
      },
      (err: unknown) => {
        inFlight = undefined;
        throw err;
      },
    );
    return inFlight;
  };
}
