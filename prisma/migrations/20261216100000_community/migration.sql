-- One source for public standings and award placement. Never rank the filtered subset.
CREATE VIEW championship_ranks AS
WITH totals AS (
 SELECT championship_id,user_id,count(*)::int AS total,
 count(*) FILTER(WHERE status='won')::int AS wins,
 count(*) FILTER(WHERE status='lost')::int AS losses,
 coalesce(sum(score_delta) FILTER(WHERE status IN ('won','lost')),0) AS score
 FROM championship_bets GROUP BY championship_id,user_id
)
SELECT *, CASE WHEN wins+losses>0 THEN row_number() OVER(
 PARTITION BY championship_id ORDER BY (wins+losses>0) DESC,score DESC,wins DESC,user_id)::int END AS rank
FROM totals;

CREATE TABLE community_profiles(
 user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
 public_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
 enrolled timestamptz NOT NULL DEFAULT now(),
 dirty boolean NOT NULL DEFAULT false,
 blocked boolean NOT NULL DEFAULT false,
 xp int NOT NULL DEFAULT 0 CHECK(xp>=0),
 stats jsonb NOT NULL DEFAULT '{}',
 dynamic boolean NOT NULL DEFAULT true,
 cosmetic text,
 featured text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX community_dirty ON community_profiles(user_id) WHERE dirty;
CREATE FUNCTION community_enroll() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO community_profiles(user_id) VALUES(NEW.id); RETURN NEW; END $$;
CREATE TRIGGER community_signup AFTER INSERT ON app_users FOR EACH ROW EXECUTE FUNCTION community_enroll();
INSERT INTO community_profiles(user_id) SELECT id FROM app_users ON CONFLICT DO NOTHING;

CREATE TABLE experience_events(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES app_users(id),
 source text NOT NULL, revision int NOT NULL,
 kind text NOT NULL, amount int NOT NULL, reason text NOT NULL,
 bet_id uuid REFERENCES yolo_bets(id), championship_id uuid REFERENCES championships(id),
 version text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(user_id,source,revision)
);
CREATE INDEX experience_history ON experience_events(user_id,created_at DESC);
CREATE TABLE achievement_unlocks(
 user_id uuid NOT NULL REFERENCES app_users(id), badge text NOT NULL, source text NOT NULL,
 version text NOT NULL, unlocked_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,badge)
);
CREATE FUNCTION community_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Append a correction instead'; END $$;
CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE ON experience_events FOR EACH ROW EXECUTE FUNCTION community_immutable();
CREATE FUNCTION community_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE community_profiles SET xp=xp+NEW.amount WHERE user_id=NEW.user_id; RETURN NEW; END $$;
CREATE TRIGGER ledger_balance AFTER INSERT ON experience_events FOR EACH ROW EXECUTE FUNCTION community_balance();

-- Capture finalization time only for new approvals. Existing history requires explicit backfill.
ALTER TABLE championships ADD COLUMN approved_at timestamptz;
CREATE FUNCTION community_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.finalized AND NOT OLD.finalized THEN
  NEW.approved_at:=clock_timestamp();
  UPDATE community_profiles SET dirty=true WHERE user_id IN (SELECT user_id FROM championship_entries WHERE championship_id=NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stamp_final BEFORE UPDATE ON championships FOR EACH ROW EXECUTE FUNCTION community_final();
CREATE FUNCTION community_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE community_profiles SET dirty=true WHERE user_id=NEW.user_id OR user_id IN (
 SELECT e.user_id FROM championship_entries e JOIN championship_bets b USING(championship_id)
 JOIN championships c ON c.id=e.championship_id WHERE b.id=NEW.id AND c.finalized);
 RETURN NEW;
END $$;
CREATE TRIGGER queue_result AFTER INSERT OR UPDATE OF status,resolved_at,score_delta,result_price ON yolo_bets
 FOR EACH ROW EXECUTE FUNCTION community_result();

CREATE TABLE lounge_messages(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), author uuid NOT NULL REFERENCES app_users(id),
 body text NOT NULL CHECK(length(body) BETWEEN 1 AND 500),
 reply uuid REFERENCES lounge_messages(id), sent timestamptz NOT NULL DEFAULT clock_timestamp(), removed boolean NOT NULL DEFAULT false
);
CREATE INDEX lounge_timeline ON lounge_messages(sent DESC,id DESC);
CREATE INDEX lounge_sender ON lounge_messages(author,sent DESC);
CREATE TABLE lounge_actions(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor uuid NOT NULL REFERENCES app_users(id),
 target uuid NOT NULL REFERENCES app_users(id), message uuid REFERENCES lounge_messages(id),
 action text NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), until_at timestamptz
);
CREATE INDEX lounge_restrictions ON lounge_actions(target,action,until_at);
CREATE INDEX lounge_preferences ON lounge_actions(actor,action,target);
CREATE TRIGGER moderation_immutable BEFORE UPDATE OR DELETE ON lounge_actions FOR EACH ROW EXECUTE FUNCTION community_immutable();

-- Keep private records off Supabase's browser-facing data API.
ALTER TABLE community_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE experience_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE achievement_unlocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE lounge_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE lounge_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON championship_ranks,community_profiles,experience_events,achievement_unlocks,lounge_actions,lounge_messages FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
 FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated') LOOP
  EXECUTE format('REVOKE ALL ON championship_ranks,community_profiles,experience_events,achievement_unlocks,lounge_actions,lounge_messages FROM %I',role_name);
 END LOOP;
END $$;
CREATE INDEX community_cohorts ON yolo_bets(ticker,target_price,created_at);
CREATE INDEX community_history ON yolo_bets(user_id,entry_timestamp);
