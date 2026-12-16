-- Run in a blank test database with psql -v ON_ERROR_STOP=1 -f championship-check.sql
BEGIN;
CREATE TABLE app_users(id uuid PRIMARY KEY);
CREATE TABLE yolo_bets(id uuid,user_id uuid,entry_timestamp timestamptz,created_at timestamptz,
 expires_at timestamptz,ticker text,entry_price numeric,target_price numeric,status text,score_delta numeric);
\ir migrations/20261215150000_championships/migration.sql
INSERT INTO app_users VALUES(gen_random_uuid());
INSERT INTO championships(kind,starts_at,ends_at,cutoff,min_seconds,max_seconds,minimum_age,countries,tickers,rules,pool,approved,funded,published)
 SELECT k, now()-interval '2 hours',now()+interval '2 days',now()+interval '1 day',60,7200,18,ARRAY['CO'],ARRAY['ABC'],'test rules',10001,true,true,true
 FROM unnest(ARRAY['weekly','monthly']) k;
INSERT INTO championship_entries SELECT c.id,u.id,now()-interval '1 hour','CO' FROM championships c CROSS JOIN app_users u;
INSERT INTO yolo_bets SELECT gen_random_uuid(),id,d,d,d+interval '30 minutes','ABC',100,120,'active',NULL FROM app_users CROSS JOIN unnest(ARRAY[now(),now()-interval '90 minutes']) d;
DO $$
BEGIN
 IF (SELECT count(*) FROM championship_bets)<>2 OR (SELECT count(distinct id) FROM championship_bets)<>1 THEN RAISE EXCEPTION 'Bad eligibility'; END IF;
 IF (SELECT min(first_prize) FROM championships)<>6001 THEN RAISE EXCEPTION 'Bad distribution'; END IF;
 BEGIN
 UPDATE championships SET first_prize=first_prize+1,second_prize=second_prize-1;
 RAISE EXCEPTION 'Unlocked distribution';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'Published terms are locked' THEN RAISE; END IF; END;
END $$;
ROLLBACK;
