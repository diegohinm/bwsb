import test from "node:test";
import assert from "node:assert/strict";
import { calculateYoloScore, meetsMinimumTargetMove, targetTouched } from "../yoloScore.service.js";
import { calculateBanbetScore } from "../banbetScore.service.js";

function reddit(outcome:string, targetPrice=110, durationSeconds=86400) {
  return calculateBanbetScore({outcome,entryPrice:100,targetPrice,durationSeconds})?.score;
}
function native(outcome:"won"|"lost", targetPrice=110) {
  const result = calculateYoloScore({entryPrice:100,targetPrice,volatilityAtEntry:0.5,
    createdAt:new Date("2026-01-01Z"),expiresAt:new Date("2026-01-02Z"),outcome});
  assert.ok(result.scorable);
  return result.scoreDelta;
}
test("independent source outcomes and incompatible penalty scales",()=>{
  assert.ok(reddit("won")!+native("won")>0);
  assert.ok(reddit("lost")!+native("lost")<0);
  assert.equal(reddit("lost"),-reddit("won")!);
  assert.ok(reddit("won",110,3600)!>reddit("won")!);
  assert.ok(native("won")>Math.abs(native("lost")));
  assert.equal(reddit("expired"),undefined);
  assert.equal(reddit("won",1101),undefined);
  assert.equal(reddit("won",110,0),undefined);
});
test("opposing calls can net positive or negative depending on which wins",()=>{
  const a=reddit("lost",90)!+native("won");
  const b=reddit("won",90)!+native("lost");
  console.log({nativeWins:a,redditWins:b, bothLose:reddit("lost",90)!+native("lost")});
  assert.ok(a>0);
  assert.ok(b<0);
});
test("overlapping windows and minimum moves",()=>{
  assert.equal(meetsMinimumTargetMove(100,100.01),false);
  assert.equal(meetsMinimumTargetMove(100,110),true);
  assert.equal(targetTouched("up",110,{high:109,low:89}),false);
  assert.equal(targetTouched("up",110,{high:111,low:89}),true);
  assert.equal(targetTouched("down",90,{high:111,low:89}),true);
  assert.ok(native("won",120)>native("won",110));
  assert.ok(native("won",100000)<=1000);
});
