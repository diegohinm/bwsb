import { regularBarCutoff } from "../../market-data/marketData.util.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rankWindows } from "../../../jobs/refreshTickerStrip.job.js";
import { coverage, momentum, tapeConfig } from "../tapeMomentum.js";
import { tapePrice, tapeSession } from "../tapeMarket.js";

test("adjacent rolling windows count once per symbol, including previous unranked mentions", () => {
  const end = Date.parse("2026-11-10T12:23Z");
  const row = (offset: number, ...tickers: string[]) => ({
    postedAt: new Date(end + offset), tickers, confidence: 1, stance: "bullish",
  });
  const day = tapeConfig.period;
  const rows = [
    row(0, "XYZ", "XYZ", "NEW"), row(-day+1, "XYZ"), row(-day, "XYZ"),
    row(-2*day, "NEW"), row(1, "FUTURE"),
    ...Array.from({ length: 26 }, (_, i) => row(-day, "A" + i)),
  ];
  const result = rankWindows(rows, end, true);
  assert.deepEqual(result.top.map(t => [t.symbol,t.mentionCount]), [["XYZ",2],["NEW",1]]);
  assert.deepEqual(result.previous, { XYZ: 1, NEW: 0 });
  assert.equal(rankWindows(rows, end, false).previous, null);
  const many = rankWindows([row(0,...Array.from({length: 35}, (_,i) => "T" + (99-i)))], end, true);
  assert.equal(many.top.slice(0,tapeConfig.limit).length,20);
  assert.equal(many.top[0].symbol,"T65");
});

test("comparison requires both WSB streams without gaps or unfinished pagination", () => {
  const end = 3*tapeConfig.period;
  const page = {community:"wallstreetbets",start:0,end,complete:true};
  assert.equal(coverage([[page],[page]],end).complete,true);
  for (const bad of [{community:"stocks"},{complete:false},{start:end-1000}]) {
    assert.equal(coverage([[page],[{...page,...bad}]],end).complete,false);
  }
  assert.equal(coverage([[page],[]],end).end,0);
});

test("momentum thresholds apply before rounding and NEW requires confirmed zero", () => {
  for (const [current, previous, growth, hot] of [
    [30,15,100,true],[410,200,105,true],[130,100,30,false],[4,1,300,false],
    [40,9,344,false],[65,100,-35,false],[100,100,0,false],[399,200,100,false],
  ] as const) {
    const m = momentum(current,previous);
    assert.equal(Math.round(m.mentionGrowthPct!),growth);
    assert.equal(m.isHot,hot);
  }
  for (const previous of [0,null]) {
    const m = momentum(100,previous);
    assert.equal(m.mentionGrowthPct,null);
    assert.equal(m.isNew,previous === 0);
    assert.equal(m.isHot,false);
  }
});

test("weekend, holiday, early close and active quotes compare against exact prior session", () => {
  for (const [now, bar, prior, closed] of [
    ["2026-11-15T17:00Z","2026-11-13T20:59Z","2026-11-12T20:59Z",true],
    ["2026-11-26T17:00Z","2026-11-25T20:59Z","2026-11-24T20:59Z",true],
    ["2026-11-27T18:30Z","2026-11-27T17:59Z","2026-11-25T20:59Z",true],
    ["2026-11-30T16:00Z","2026-11-30T15:44Z","2026-11-27T17:59Z",false],
  ] as const) {
    const available = Date.parse(now) - 15*60000;
    assert.equal(regularBarCutoff(available), closed ? Date.parse(bar)+60000 : available);
    const session = tapeSession(new Date(now),15)!;
    const value = (at:string,price:number) => ({observedAt:new Date(at),price,provider:"databento",delayMinutes:15});
    const result = tapePrice(session,[value(bar,105),value(prior,100)]);
    assert.equal(result?.changePct,5);
    assert.equal(tapePrice(session,[value(new Date(Date.parse(bar) - 60000).toISOString(),105)])?.price ?? null,
      closed ? null : 105);
    if (!closed) assert.equal(tapePrice(session,[{...value(bar,105),delayMinutes:30}]),null);
    assert.equal(result?.isLastRegularClose,closed);
    assert.equal(tapePrice(session,[value(prior,100)]),null);
    assert.equal(tapePrice(session,[value(bar,105)])?.changePct,null);
  }
});
