import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseBotDeadline } from "../banbetIngest.service.js";
import {
  isBanbetActiveStatusMessage,
  isNonBetBotMessage,
  parseBanbetCreated,
  parseBanbetResult,
} from "../../wsb/banbetBotParser.service.js";

/**
 * THE BUG THESE TESTS EXIST FOR.
 *
 * r/wallstreetbets' banbet bot writes its deadline three different ways, and
 * only one of them was recognised. Every live confirmation therefore produced
 * no expiry, the ingestion skipped the row rather than invent one, and with no
 * confirmed bet on record every later "BanBet Won/Lost" message had nothing to
 * attach to. The pipeline reported success while writing nothing at all.
 *
 * Every string below is copied VERBATIM from a comment stored in
 * `social_comments`, not paraphrased. A fixture written from memory would have
 * passed against the broken parser, which is precisely how this went unnoticed.
 */

/** Tue 2026-12-01, 16:32 America/New_York (= 21:32Z, EST). */
const POSTED_TUE = new Date("2026-12-01T21:32:26.000Z");

describe("the bot's deadline, in every shape it actually publishes", () => {
  it("reads a WEEKDAY deadline — the shape that broke ingestion", () => {
    const deadline = parseBotDeadline("Fri 4:32 PM ET", POSTED_TUE);
    assert.notEqual(deadline, null, "a weekday deadline must parse");
    // The command was `!Banbet ANT 100 3d`: Tuesday + 3 days is Friday, and
    // 4:32 PM ET on 2026-12-04 is 21:32Z.
    assert.equal(deadline?.toISOString(), "2026-12-04T21:32:00.000Z");
  });

  it("reads a WEEKDAY + DATE deadline, which longer-dated bets use", () => {
    const deadline = parseBotDeadline("Mon, Dec 14, 12:46 PM ET", POSTED_TUE);
    assert.equal(deadline?.toISOString(), "2026-12-14T17:46:00.000Z");
  });

  it("still reads the undecorated month-and-day form", () => {
    const deadline = parseBotDeadline("Dec 14, 12:46 PM", POSTED_TUE);
    assert.equal(deadline?.toISOString(), "2026-12-14T17:46:00.000Z");
  });

  it("treats the same weekday as NEXT week, never as already expired", () => {
    // "Tue 4:00 PM" on a Tuesday afternoon is a seven-day bet. Resolving it to
    // the same afternoon would expire the bet before it was placed.
    const deadline = parseBotDeadline("Tue 4:00 PM ET", POSTED_TUE);
    assert.equal(deadline?.toISOString(), "2026-12-08T21:00:00.000Z");
    assert.ok(deadline!.getTime() > POSTED_TUE.getTime());
  });

  it("crosses a month boundary without calendar arithmetic of its own", () => {
    // Posted Monday 2026-11-30; "Thu" is 2026-12-03.
    const posted = new Date("2026-11-30T18:00:00.000Z");
    const deadline = parseBotDeadline("Thu 1:00 PM ET", posted);
    assert.equal(deadline?.toISOString(), "2026-12-03T18:00:00.000Z");
  });

  it("rolls a January deadline into the next year", () => {
    const posted = new Date("2026-12-28T15:00:00.000Z");
    const deadline = parseBotDeadline("Jan 3, 9:30 AM", posted);
    assert.equal(deadline?.getUTCFullYear(), 2027);
  });

  it("falls back to a bare duration", () => {
    const deadline = parseBotDeadline("3d", POSTED_TUE);
    assert.equal(deadline?.toISOString(), "2026-12-04T21:32:26.000Z");
  });

  it("returns null rather than inventing an expiry it cannot read", () => {
    assert.equal(parseBotDeadline("sometime soon", POSTED_TUE), null);
    assert.equal(parseBotDeadline("", POSTED_TUE), null);
  });

  it("handles EST and EDT from the date, not from the label", () => {
    // July is EDT (-4): 1:00 PM local is 17:00Z, not 18:00Z.
    const summer = new Date("2026-07-07T12:00:00.000Z");
    assert.equal(parseBotDeadline("Thu 1:00 PM ET", summer)?.toISOString(), "2026-07-09T17:00:00.000Z");
  });
});

describe("the bot's linked Markdown, which also broke ingestion", () => {
  /** Verbatim: the bot wraps the ticker AND its tally in links on some rows. */
  const WON_LINKED =
    "**BanBet Won** — /u/Beginning-Fig-9089 ([5W - 2L, 71%](https://www.reddit.com/r/wallstreetbets/comments/1y73yp2/?devvitshare=%7B%22userData%22%3A%22%7B%5C%22v%5C%22%3A1%7D%22%7D))\n\n" +
    "| Ticker | Entry → Target | Move | Time | Result |\n" +
    "|:---:|:---:|:---:|:---:|:---:|\n" +
    "| [**AMD**](https://www.reddit.com/r/wallstreetbets/comments/1y73yp2/?devvitshare=%7B%22x%22%3A1%7D) ▲ | $406.49 → $426.82 | +5.0% | 9h 57m | Won |";

  it("parses an outcome whose ticker is a link", () => {
    const parsed = parseBanbetResult(WON_LINKED);
    assert.notEqual(parsed, null, "a linked ticker row must still parse");
    assert.equal(parsed?.ticker, "AMD");
    assert.equal(parsed?.entryPrice, 406.49);
    assert.equal(parsed?.targetPrice, 426.82);
    assert.equal(parsed?.outcome, "won");
    assert.equal(parsed?.side, "bull");
  });

  it("still reads the W/L tally when it is a link", () => {
    assert.deepEqual(parseBanbetResult(WON_LINKED)?.record, {
      wins: 5,
      losses: 2,
      winRatePercent: 71,
    });
  });

  it("parses the plain form identically", () => {
    const plain =
      "**BanBet Lost** — /u/dba2k15 (0W - 1L, 0%)\n\n" +
      "| Ticker | Entry → Target | Move | Time | Result |\n" +
      "|:---:|:---:|:---:|:---:|:---:|\n" +
      "| **NVDA** ▲ | $164.85 → $200.00 | +21.3% | 3d | Lost |";
    const parsed = parseBanbetResult(plain);
    assert.equal(parsed?.ticker, "NVDA");
    assert.equal(parsed?.outcome, "lost");
    assert.equal(parsed?.entryPrice, 164.85);
  });
});

describe("the second status reply, which was counted as a parse failure", () => {
  /** Verbatim. A bare `!banbet` when the user HAS an active bet. */
  const ACTIVE_STATUS =
    "| Ticker | Target | Entry | Current | Move | Expires |\n" +
    "|:---:|:---:|:---:|:---:|:---:|:---:|\n" +
    "| **SPY** ▲ | $780.37 (above) | $736.20 | $739.38 | +6.0% | Fri 10:08 AM ET |";

  it("is recognised as a status reply", () => {
    assert.equal(isBanbetActiveStatusMessage(ACTIVE_STATUS), true);
    assert.equal(isNonBetBotMessage(ACTIVE_STATUS), true);
  });

  it("is NOT a confirmation — it must never create a bet", () => {
    // It has no "BanBet Created" header, so it establishes no new record. Its
    // six columns would otherwise misalign onto a confirmation's five.
    assert.equal(parseBanbetCreated(ACTIVE_STATUS), null);
    assert.equal(parseBanbetResult(ACTIVE_STATUS), null);
  });

  it("does not swallow a real confirmation", () => {
    const created =
      "**BanBet Created** ▼ | **Record:** 4W - 1L\n\n" +
      "| Ticker | Target | Entry | Move | Expires |\n" +
      "|:---:|:---:|:---:|:---:|:---:|\n" +
      "| **ANT** | $100.00 (below) | $110.82 | -9.8% | Fri 4:32 PM ET |";
    assert.equal(isBanbetActiveStatusMessage(created), false);
    const parsed = parseBanbetCreated(created);
    assert.equal(parsed?.ticker, "ANT");
    assert.equal(parsed?.entryPrice, 110.82);
    assert.equal(parsed?.targetPrice, 100);
    assert.equal(parsed?.side, "bear");
    assert.equal(parsed?.expiresAtRaw, "Fri 4:32 PM ET");
  });
});

describe("a confirmation the bot never accepted", () => {
  it("treats a refusal as no bet at all", () => {
    const err = "**BanBet Error** — You already have an active banbet — wait for it to resolve";
    assert.equal(parseBanbetCreated(err), null);
    assert.equal(parseBanbetResult(err), null);
    assert.equal(isNonBetBotMessage(err), true);
  });
});
