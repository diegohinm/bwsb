import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { globalQuery } from "../services/arena/globalRanking.js";
import { useTestRedditPolicy } from "../services/social/__tests__/redditPolicyFixture.js";

// No application connection. Load the production parameterized query into a
// disposable PostgreSQL server, with no network and no mounted volumes.
//
// Banbet points are Reddit-derived statistics: they count only Banbets whose
// provider is permitted analytics. The query is built under an explicit policy
// permitting arctic_shift; a mindcase Banbet (not permitted) must change nothing.
test("verified consolidation, periods, corrections, replay and unlink", () => {
  const restorePolicy = useTestRedditPolicy({ providers: ["arctic_shift"] });
  const q = (() => {
    try {
      return globalQuery("monthly", new Date("2026-12-20T12:00Z"),1,10);
    } finally {
      restorePolicy();
    }
  })();
  const literal=(v:unknown):string => v instanceof Date ? "'"+v.toISOString()+"'"
    : Array.isArray(v) ? "ARRAY["+v.map((s)=>"'"+String(s).replace(/'/g,"''")+"'").join(",")+"]::text[]"
    : String(Number(v));
  const args=q.values.map(literal).join(",");
  const id="00000000-0000-0000-0000-000000000001";
  const run="execute board("+args+");";
  const input=`
    create temp table community_profiles(user_id uuid,blocked boolean);
    create temp table reddit_accounts(user_id uuid,reddit_username_normalized text unique,verification_status text,verified_at timestamptz);
    create temp table yolo_bets(user_id uuid,status text,score_delta numeric,resolved_at timestamptz default '2026-12-05');
    alter table yolo_bets add column ticker text;
    create unique index yolo_bets_one_active_per_ticker on yolo_bets(user_id,ticker) where status='active';
    insert into yolo_bets(user_id,status,ticker) values ('${id}','active','ABC');
    do $$ begin
      insert into yolo_bets(user_id,status,ticker) values ('${id}','active','ABC');
      raise exception 'Duplicate accepted';
    exception when unique_violation then null; end $$;
    create temp table wsb_banbets(id int primary key,display_username text,username_hash text,confirmation text,is_mock boolean,status text,score_delta numeric,provider text,resolved_at timestamptz default '2026-12-05');
    insert into yolo_bets values ('${id}','won',500),('${id}','lost',-50),('${id}','won',200),
      ('${id}','active',900),('${id}','cancelled',800); insert into yolo_bets values ('${id}','won',700,'2026-11-01');
    insert into wsb_banbets select i,'Trader','abc','confirmed',false,'won',v,'arctic_shift' from unnest(array[100,100,150]) with ordinality x(v,i);
    insert into wsb_banbets select * from wsb_banbets on conflict do nothing;
    insert into wsb_banbets values (99,'Trader','abc','confirmed',false,'won',10000,'mindcase');
    insert into reddit_accounts values ('${id}','trader','pending',null);
    prepare board as ${q.text};
    ${run}
    update reddit_accounts set verification_status='verified',verified_at=now();
    ${run}
    update wsb_banbets set status='lost',score_delta=-100 where id=1;
    ${run}
    delete from reddit_accounts;
    ${run}`;
  const result=spawnSync("docker",["run","--rm","-i","--network","none","postgres:16-alpine","sh","-ec",
    "mkdir /tmp/db; chown postgres /tmp/db; su-exec postgres initdb -D /tmp/db >/dev/null; su-exec postgres pg_ctl -D /tmp/db -w start >/dev/null; psql -U postgres -qAt -v ON_ERROR_STOP=1"],
    {input,encoding:"utf8"});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/),[
    id+"|||650|650|1","|u/trader|350||350|2",id+"||350|650|1000|1",
    id+"||150|650|800|1",id+"|||650|650|1","|u/trader|150||150|2"
  ]);
});
