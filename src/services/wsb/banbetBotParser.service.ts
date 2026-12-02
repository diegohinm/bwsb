/**
 * THE BANBET PROTOCOL, AS r/wallstreetbets ACTUALLY RUNS IT.
 *
 * A banbet is not a phrase someone wrote — it is a COMMAND to a bot, and the
 * bot's replies are the authoritative record of what was wagered and how it
 * resolved. Four message shapes make up the whole protocol, all posted by
 * `verified-trader`:
 *
 *   1. the user's command      `!banbet NBIS -10% 5d`
 *   2. the bot's confirmation  **BanBet Created** … | Ticker | Target | Entry | …
 *   3. the bot's outcome       **BanBet Won/Lost** — /u/name … | Entry → Target | …
 *   4. a status reply          **No Active BanBet** …
 *
 * WHY THIS REPLACES INFERRING BETS FROM PROSE. The extractor this sits beside
 * reads free text — "NVDA hits 150 by Friday" — and has to guess whether a
 * sentence was a wager at all. That guess is unfalsifiable, it cannot know the
 * entry price, it has no outcome, and it produced seven rows. The bot publishes
 * every one of those facts explicitly, so parsing IT turns a scoreboard built on
 * inference into one built on record.
 *
 * IDENTITY, AND WHY IT IS NOT A DE-ANONYMIZATION. This codebase never stores
 * Reddit usernames: authors are hashed one-way at ingestion and that stays true.
 * A banbet's username is different in kind — the bettor invoked a public bot,
 * and the bot REPUBLISHES their handle in its outcome comment ("— /u/Cosmic64X
 * (0W - 4L, 0%)"). The name is part of the scoreboard's own published content,
 * not something recovered from an author field, and a leaderboard of public
 * calls is the entire point of the feature. So it is read from the message
 * text, and the hashing elsewhere is left exactly as it is.
 *
 * EVERY PARSER HERE IS PURE AND TOTAL: it returns null rather than throwing,
 * and never half-fills a record. A malformed message must produce no banbet at
 * all, because a bet with a guessed price is worse than a bet nobody counted.
 */

/** The bot that owns the protocol. Messages from anyone else are not records. */
export const BANBET_BOT_AUTHOR = "verified-trader";

export type BanbetSideParsed = "bull" | "bear";

/** `!banbet NBIS -10% 5d` — the user's wager, before the bot priced it. */
export interface ParsedBanbetCommand {
  ticker: string;
  /** An absolute price target, when the author named one. */
  targetPrice: number | null;
  /** A percentage move, when the author named one instead. Signed. */
  targetPercent: number | null;
  /** The requested horizon in milliseconds, when parseable. */
  durationMs: number | null;
  /** The raw duration token, kept for diagnostics on a parse failure. */
  rawDuration: string | null;
}

/** The bot's confirmation: the authoritative terms of the bet. */
export interface ParsedBanbetCreated {
  ticker: string;
  targetPrice: number;
  /** The price when the bet was opened. The denominator of every return. */
  entryPrice: number;
  /** Target move from entry, as the bot computed it. Signed. */
  movePercent: number;
  side: BanbetSideParsed;
  /** The bot's deadline, as written. Parsed against the message's own date. */
  expiresAtRaw: string;
}

/** The bot's outcome message. */
export interface ParsedBanbetResult {
  /** The bettor's REAL Reddit handle, as the bot published it. */
  username: string;
  ticker: string;
  entryPrice: number;
  targetPrice: number;
  /**
   * The bot's own `Move` column, ROUNDED as it published it (+0.9%).
   *
   * Kept distinct from `targetMovePct` on purpose. The bot rounds to one
   * decimal, so scoring from this number would award different points to two
   * identical predictions whose rounding fell either side of a boundary.
   */
  reportedMovePct: number;
  /**
   * The exact move from entry to target, computed from the two prices the bot
   * published: `|(target − entry) / entry| × 100`. SIGNLESS, because magnitude
   * is what the score rewards and a correct bear call is as hard as a bull one.
   *
   * This is the number scoring uses.
   */
  targetMovePct: number;
  side: BanbetSideParsed;
  /** `won` | `lost` | `expired`, exactly as the bot declared it. */
  outcome: "won" | "lost" | "expired";
  /** How long the bet ran, as written ("4w 2d", "4h 59m"). */
  durationRaw: string;
  /**
   * `durationRaw` in seconds. ROUNDED AT SOURCE — the bot prints "14m", not
   * "14m 22s" — so `durationPrecision` records how coarse the figure is rather
   * than letting a scorer treat it as exact.
   */
  durationSeconds: number | null;
  /** The coarsest unit the bot used: a "3d" bet is accurate to the day. */
  durationPrecision: "minute" | "hour" | "day" | "week" | null;
  /** The bot's running tally for this user at resolution time. */
  record: { wins: number; losses: number; winRatePercent: number } | null;
}

const DURATION_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * A duration token: a number and a unit, where the unit may be a single letter
 * or the whole word.
 *
 * BOTH SPELLINGS ARE REAL. The bot writes "3d" and "1d 18h" in its tables, and
 * "60 minutes" in a confirmation's Expires column — and the single-letter
 * pattern silently rejected the latter, because after the `m` in "minutes"
 * there is no word boundary. Four live confirmations were discarded for it.
 *
 * The longer alternatives come FIRST so "minutes" is not matched as a bare "m"
 * with trailing text; the unit is then identified by its first letter.
 */
const DURATION_TOKEN = /(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|[mhdw])\b/gi;

/**
 * HOW COARSE the bot's duration figure is — the smallest unit it bothered to
 * print, which bounds how exact the number can be.
 *
 * "14m" means somewhere in that minute, "3d" means somewhere in that day. A
 * scorer that treats a day-precision duration as a measurement to the second
 * is claiming precision the record never had, so the precision travels with
 * the value instead of being inferred later.
 */
export function coarsestDurationUnit(
  raw: string | null | undefined,
): "minute" | "hour" | "day" | "week" | null {
  if (!raw) return null;
  const units = [...raw.matchAll(DURATION_TOKEN)].map((m) =>
    (m[2] ?? "").charAt(0).toLowerCase(),
  );
  if (units.length === 0) return null;
  // The FINEST unit present is the precision: "1d 18h" is accurate to the hour.
  if (units.includes("m")) return "minute";
  if (units.includes("h")) return "hour";
  if (units.includes("d")) return "day";
  return "week";
}

/**
 * `4w 2d`, `5d`, `4h 59m`, `2W`, `60 minutes` → milliseconds.
 *
 * Multi-unit and case-insensitive because every one of those appears in real
 * commands and in the bot's own columns. Returns null when nothing parsed,
 * rather than zero — "no horizon given" and "a zero-length bet" are different,
 * and only one of them is a bet.
 */
export function parseDuration(raw: string | null | undefined): number | null {
  if (!raw) return null;
  let total = 0;
  let matched = false;
  for (const m of raw.matchAll(DURATION_TOKEN)) {
    const value = Number(m[1]);
    const unit = DURATION_UNIT_MS[(m[2] ?? "").charAt(0).toLowerCase()];
    if (!Number.isFinite(value) || unit === undefined) continue;
    total += value * unit;
    matched = true;
  }
  return matched ? total : null;
}

/** `$1,548.17` → 1548.17. Null on anything that is not a number. */
function money(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[$,\s]/g, "");
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function percent(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw.replace(/[%+\s]/g, "").replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

/**
 * The user's command.
 *
 * BOTH TARGET FORMS ARE REAL and neither can be dropped: `!banbet SKHY 160 3w`
 * names an absolute price, `!banbet NBIS -10% 5d` names a move. The bot resolves
 * either into an absolute target, so this only has to record which was asked
 * for — the authoritative number comes from the confirmation.
 *
 * A bare `!banbet` with no arguments is a real thing people post (it is how the
 * bot is asked for a status), and it is NOT a bet. It parses to null.
 */
export function parseBanbetCommand(body: string | null | undefined): ParsedBanbetCommand | null {
  if (!body) return null;
  const match = /^\s*!banbet\s+(.+)$/i.exec(body.trim());
  if (!match) return null;

  const rest = (match[1] ?? "").trim();
  // Ticker first, then the target, then whatever horizon is left.
  const parts = rest.split(/\s+/).filter(Boolean);
  const rawTicker = parts[0];
  if (!rawTicker) return null;

  const ticker = rawTicker.replace(/^\$/, "").toUpperCase();
  if (!/^[A-Z]{1,5}$/.test(ticker)) return null;

  const targetToken = parts[1] ?? null;
  const durationToken = parts.slice(2).join(" ") || null;

  let targetPrice: number | null = null;
  let targetPercent: number | null = null;

  if (targetToken) {
    if (/%/.test(targetToken)) {
      targetPercent = percent(targetToken.replace(/^\+/, ""));
      // A percentage keeps its sign: -10% is a bear call, +10% a bull one.
      if (targetPercent !== null && /^-/.test(targetToken)) {
        targetPercent = -Math.abs(targetPercent);
      }
    } else {
      targetPrice = money(targetToken);
    }
  }

  // Neither a price nor a move means no wager was actually stated.
  if (targetPrice === null && targetPercent === null) return null;

  return {
    ticker,
    targetPrice,
    targetPercent,
    durationMs: parseDuration(durationToken),
    rawDuration: durationToken,
  };
}

/**
 * THE TICKER CELL, which the bot writes two different ways.
 *
 * Plain:  `| **NVDA** ▲ |`
 * Linked: `| [**AMD**](https://www.reddit.com/...) ▲ |`
 *
 * The linked form appeared in real outcome messages and silently broke
 * ingestion: the old pattern required `**` immediately after the pipe, so a
 * linked row matched nothing and the whole message was discarded as
 * unparseable. Both forms carry identical data, so the link wrapper is
 * optional rather than a second regex to keep in step.
 *
 * Capture 1 is the ticker, capture 2 the direction arrow when present.
 */
const TICKER_CELL = String.raw`\|\s*(?:\[\s*)?\*\*([A-Za-z.]{1,6})\*\*(?:\s*\]\([^)]*\))?\s*([▲▼]?)\s*`;

/** The arrow the bot uses for direction. ▲ is a bull call, ▼ a bear one. */
function sideFromArrow(text: string): BanbetSideParsed | null {
  if (text.includes("▲")) return "bull";
  if (text.includes("▼")) return "bear";
  return null;
}

/**
 * Direction, decided by PRICES rather than by sentiment.
 *
 * The arrow is preferred because the bot states it outright; the comparison is
 * the fallback and means the same thing. Sentiment is deliberately not
 * consulted anywhere: a bearish-sounding rant attached to a bet that the price
 * RISES is still a bull call, and the wager is what is being scored.
 */
function resolveSide(
  arrowText: string,
  entryPrice: number,
  targetPrice: number,
): BanbetSideParsed {
  return sideFromArrow(arrowText) ?? (targetPrice >= entryPrice ? "bull" : "bear");
}

/**
 * `**BanBet Created** ▼ | **Record:** 2W - 1L`
 * `| **NBIS** | $202.10 (below) | $224.55 | -10.0% | Sep 17, 9:26 PM |`
 */
export function parseBanbetCreated(body: string | null | undefined): ParsedBanbetCreated | null {
  if (!body || !/\*\*BanBet Created\*\*/i.test(body)) return null;

  // The data row is the one naming a bolded ticker; the header and the
  // alignment row are skipped by that requirement alone.
  const row = new RegExp(
    `${TICKER_CELL}\\|([^|]*)\\|([^|]*)\\|([^|]*)\\|([^|]*)\\|`,
  ).exec(body);
  if (!row) return null;

  const ticker = (row[1] ?? "").toUpperCase();
  const targetPrice = money((row[3] ?? "").replace(/\((?:above|below)\)/i, ""));
  const entryPrice = money(row[4]);
  const movePercent = percent(row[5]);
  const expiresAtRaw = (row[6] ?? "").trim();

  if (targetPrice === null || entryPrice === null || movePercent === null) return null;
  if (entryPrice <= 0) return null;

  // The header carries the arrow for a Created message, not the row.
  const header = body.slice(0, body.indexOf("\n") + 1 || undefined);

  return {
    ticker,
    targetPrice,
    entryPrice,
    movePercent,
    side: resolveSide(header, entryPrice, targetPrice),
    expiresAtRaw,
  };
}

/**
 * `**BanBet Lost** — /u/Cosmic64X (0W - 4L, 0%)`
 * `| **SNDK** ▲ | $1548.17 → $2000.00 | +29.2% | 4w 2d | Lost |`
 */
export function parseBanbetResult(body: string | null | undefined): ParsedBanbetResult | null {
  if (!body) return null;

  // THE HANDLE, which the bot writes two ways:
  //
  //   plain   **BanBet Won** — /u/Beginning-Fig-9089 (5W - 2L, 71%)
  //   linked  **BanBet Won** — [u/JudgmentCharming355](https://…) ([16W …](…))
  //
  // Only the plain form was accepted, so a linked outcome failed at the very
  // first regex and the whole message was discarded — no bet, no score, no
  // leaderboard row, and nothing in the logs naming the handle it dropped.
  // `[u/` and `/u/` and a bare `u/` all appear, so the slash is optional and a
  // leading bracket is allowed.
  const header =
    /\*\*BanBet\s+(Won|Lost|Expired)\*\*\s*[—–-]\s*\[?\s*\/?u\/([A-Za-z0-9_-]+)/i.exec(body);
  if (!header) return null;

  const outcome = (header[1] ?? "").toLowerCase() as ParsedBanbetResult["outcome"];
  const username = header[2] ?? "";

  const row = new RegExp(
    `${TICKER_CELL}\\|\\s*([^|]*?)→([^|]*?)\\|([^|]*)\\|([^|]*)\\|`,
  ).exec(body);
  if (!row) return null;

  const ticker = (row[1] ?? "").toUpperCase();
  const entryPrice = money(row[3]);
  const targetPrice = money(row[4]);
  const reportedMovePct = percent(row[5]);
  const durationRaw = (row[6] ?? "").trim();

  if (entryPrice === null || targetPrice === null || reportedMovePct === null) return null;
  if (entryPrice <= 0) return null;
  if (targetPrice < 0) return null;

  // Computed from the prices, not read from the bot's rounded column. For the
  // real META win this is 0.8923…%, where the bot printed +0.9%.
  const targetMovePct = Math.abs((targetPrice - entryPrice) / entryPrice) * 100;
  if (!Number.isFinite(targetMovePct)) return null;

  const durationMs = parseDuration(durationRaw);

  // `(2W - 1L, 67%)` — the bot's own tally at resolution. Recorded because it is
  // an independent check on any leaderboard computed from stored rows: if the
  // two disagree, the ingestion missed bets rather than the bot being wrong.
  //
  // The bot also publishes it as a LINK — `([5W - 2L, 71%](https://…))` — so the
  // opening bracket is optional and the closing paren is not required: in the
  // linked form the percentage is followed by `](`, not by `)`.
  const tally = /\(\[?\s*(\d+)\s*W\s*-\s*(\d+)\s*L,\s*(\d+(?:\.\d+)?)\s*%/i.exec(body);

  return {
    username,
    ticker,
    entryPrice,
    targetPrice,
    reportedMovePct,
    targetMovePct,
    side: resolveSide(row[2] ?? "", entryPrice, targetPrice),
    outcome,
    durationRaw,
    durationSeconds: durationMs === null ? null : Math.round(durationMs / 1000),
    durationPrecision: coarsestDurationUnit(durationRaw),
    record: tally
      ? {
          wins: Number(tally[1]),
          losses: Number(tally[2]),
          winRatePercent: Number(tally[3]),
        }
      : null,
  };
}

/** `**No Active BanBet**` — a status reply, never a bet. */
export function isBanbetStatusMessage(body: string | null | undefined): boolean {
  return Boolean(body && /\*\*No Active BanBet\*\*/i.test(body));
}

/**
 * The OTHER status reply: "here is the bet you already have running".
 *
 * A bare `!banbet` gets one of two answers, and this is the one nobody had
 * catalogued — a bare table with no bold header at all, distinguished by a
 * `Current` column the other shapes never carry:
 *
 *   | Ticker | Target | Entry | Current | Move | Expires |
 *   | **SPY** ▲ | $780.37 (above) | $736.20 | $739.38 | +6.0% | Fri 10:08 AM ET |
 *
 * RECOGNISED, AND DELIBERATELY NOT A BET. It restates terms that a "BanBet
 * Created" message already established, so ingesting it would be a second,
 * weaker route to the same record — and its header gives no bettor at all. The
 * only thing wrong with it before was being counted as a parse failure, which
 * buried the failures that do matter.
 */
export function isBanbetActiveStatusMessage(body: string | null | undefined): boolean {
  if (!body) return false;
  if (/\*\*BanBet\s+(Created|Won|Lost|Expired|Error)\*\*/i.test(body)) return false;
  return /\|\s*Current\s*\|/i.test(body) && /\|\s*Ticker\s*\|/i.test(body);
}

/**
 * `**BanBet Error** — You already have an active banbet …`
 *
 * A refusal: the command was rejected and NO bet exists. Recognised explicitly
 * rather than left to fall through, because the ingestion counts anything it
 * cannot classify as a parse failure worth an operator's attention — and a
 * message the bot posts routinely would bury the failures that matter.
 */
export function isBanbetErrorMessage(body: string | null | undefined): boolean {
  return Boolean(body && /\*\*BanBet Error\*\*/i.test(body));
}

/**
 * A bot message that is deliberately NOT a bet.
 *
 * The distinction the ingestion needs: "recognised, and correctly produced
 * nothing" versus "did not understand". Only the second is a defect.
 */
export function isNonBetBotMessage(body: string | null | undefined): boolean {
  return (
    isBanbetStatusMessage(body) ||
    isBanbetErrorMessage(body) ||
    isBanbetActiveStatusMessage(body)
  );
}

/**
 * Does this message belong to the banbet protocol AT ALL?
 *
 * WHY THIS IS NEEDED. u/verified-trader is not only the banbet bot. The same
 * account publishes position-verification cards -- "**+121.001 SNDK** - open
 * +$281 (+3.1%) ... verified by the app" -- and posts ordinary human comments
 * in the subreddit. Across the collected history that is 1,270 of 10,304
 * messages, none of them a banbet and none of them malformed.
 *
 * Without this test every one of them was counted as a PARSE FAILURE, which
 * made the metric permanently non-zero and therefore unwatchable: the number
 * that is supposed to shout when the bot changes its format was already
 * shouting, every tick, about messages that were never banbets.
 *
 * A message is in scope if it carries any protocol signal: the word BanBet,
 * the command, or the shape of the status table the bot answers a bare
 * `!banbet` with.
 */
export function isBanbetProtocolMessage(body: string | null | undefined): boolean {
  const text = body ?? "";
  if (text.trim().length === 0) return false;
  return (
    /banbet/i.test(text) ||
    isBanbetActiveStatusMessage(text)
  );
}

/**
 * REALIZED RETURN for a resolved bet.
 *
 * WHAT THE BOT DOES AND DOES NOT PUBLISH. Its `Move` column is the TARGET move
 * — entry → target — not what the price actually did. For a WON bet those
 * coincide: the bet resolves because the target was reached, so the realized
 * move is the target move. For a LOST bet they do not, and the bot never states
 * the price at expiry, so the realized return is genuinely unknown from the
 * record alone.
 *
 * Returning null for a loss is therefore the honest answer, and the alternative
 * is worse than useless: inventing "-100%" or reusing the target move would put
 * a fabricated number into the leaderboard's average return, which is exactly
 * the statistic people would trust most.
 *
 * Sign convention follows the WAGER, not the price: a bear call that correctly
 * predicted a fall is a POSITIVE return for the bettor.
 */
export function realizedReturnPercent(
  outcome: ParsedBanbetResult["outcome"],
  movePercent: number,
): number | null {
  if (outcome !== "won") return null;
  return Math.abs(movePercent);
}
