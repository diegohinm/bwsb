import { getUsMarketSessionStatus, latestRegularSessionOpen } from "./usMarketCalendar.js";

/**
 * WHEN THE MARKET WORKER MAY ASK DATABENTO FOR BARS. Pure.
 *
 *   intraday     inside the regular session (holidays, early closes and DST
 *                from usMarketCalendar): one delayed ohlcv-1m sync per tick
 *   final_close  once, after close + delay, if the stored data does not yet
 *                reach the close — so the day ends on its real closing bar
 *   none         everything else: weekends, holidays, overnight, and after the
 *                final close has been stored. NO provider request.
 *
 * Regular session only (ENABLE_EXTENDED_HOURS=false is the default).
 */
export type MarketSyncKind = "intraday" | "final_close" | "none";

export function marketSyncPlan(params: {
  now: Date;
  delayMinutes: number;
  /** Newest stored bar/quote time for the tracked universe, if any. */
  newestStoredAt: Date | null;
  /**
   * How long after the close the final sync keeps trying. The closing minutes
   * can be published late (if the live edge is unknown, only the next day's
   * T+1 boundary proves them); retrying every tick all night would turn a
   * missing closing bar into a stream of paid requests.
   */
  finalCloseWindowHours?: number;
}): { kind: MarketSyncKind; reason: string; sessionClose: string | null } {
  const now = params.now;
  const today = getUsMarketSessionStatus(now);
  if (today.isRegularSessionOpen) {
    return { kind: "intraday", reason: "regular session open", sessionClose: today.sessionClose };
  }
  // The most recent session (today's if it already closed, else the previous one).
  const open = latestRegularSessionOpen(now);
  if (!open) return { kind: "none", reason: "no recent session", sessionClose: null };
  const session = getUsMarketSessionStatus(open);
  const close = session.sessionClose ? new Date(session.sessionClose) : null;
  if (!close) return { kind: "none", reason: "no session close", sessionClose: null };
  const delayMs = Math.max(0, params.delayMinutes) * 60_000;
  if (now.getTime() < close.getTime() + delayMs) {
    return { kind: "none", reason: "waiting for the delayed closing bar", sessionClose: close.toISOString() };
  }
  // Last bar of the session opens one minute before the close.
  const lastBar = close.getTime() - 60_000;
  if (!params.newestStoredAt || params.newestStoredAt.getTime() < lastBar) {
    const windowMs = (params.finalCloseWindowHours ?? 2) * 3_600_000;
    if (now.getTime() > close.getTime() + delayMs + windowMs) {
      return {
        kind: "none",
        reason: "closing bar still unpublished by the provider; retrying at the next session",
        sessionClose: close.toISOString(),
      };
    }
    return { kind: "final_close", reason: "closing bar not stored yet", sessionClose: close.toISOString() };
  }
  return { kind: "none", reason: "market closed; final close already stored", sessionClose: close.toISOString() };
}

/**
 * OFF-HOURS PUBLICATION CATCH-UP. Pure.
 *
 * A delayed historical dataset can publish a session hours after it closed
 * (measured: EQUS.MINI publishes session D at about 05:07Z on D+1). The time
 * rule above would then wait for the next open — Friday's close until Monday.
 * So outside the session the worker may still sync when the provider has
 * published a regular session that a stored symbol does not have yet.
 *
 * `storedAt` is the newest stored bar per relevant symbol. A symbol with no
 * stored row at all (null) does not open the gate: never-fetched symbols wait
 * for the session, so an unknown ticker cannot cause hourly retries all night.
 */
export function publicationCatchUp(params: {
  publishedThrough: Date | null;
  storedAt: ReadonlyArray<Date | null>;
}): { due: boolean; lagging: number; sessionOpen: string | null; reason: string } {
  if (!params.publishedThrough) {
    return { due: false, lagging: 0, sessionOpen: null, reason: "provider publication end unknown" };
  }
  const open = latestRegularSessionOpen(params.publishedThrough);
  if (!open) return { due: false, lagging: 0, sessionOpen: null, reason: "no published session" };
  const lagging = params.storedAt.filter((d) => d !== null && d.getTime() < open.getTime()).length;
  return {
    due: lagging > 0,
    lagging,
    sessionOpen: open.toISOString(),
    reason:
      lagging > 0
        ? `${lagging} stored symbol(s) predate the latest published session (${open.toISOString()})`
        : "stored data already includes the latest published session",
  };
}
