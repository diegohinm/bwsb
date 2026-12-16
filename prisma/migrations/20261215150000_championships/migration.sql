CREATE TABLE championships (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 kind text NOT NULL CHECK(kind IN ('weekly','monthly')),
 starts_at timestamptz NOT NULL,
 ends_at timestamptz NOT NULL,
 cutoff timestamptz NOT NULL,
 min_seconds int NOT NULL CHECK(min_seconds > 0),
 max_seconds int NOT NULL CHECK(max_seconds >= min_seconds),
 minimum_age int NOT NULL CHECK(minimum_age BETWEEN 18 AND 120),
 countries text[] NOT NULL,
 tickers text[] NOT NULL,
 rules text NOT NULL CHECK(length(trim(rules)) > 0),
 pool int NOT NULL CHECK(pool > 0),
 first_prize int NOT NULL CHECK(first_prize > 0),
 second_prize int NOT NULL CHECK(second_prize > 0),
 third_prize int NOT NULL CHECK(third_prize > 0),
 approved boolean NOT NULL DEFAULT false,
 funded boolean NOT NULL DEFAULT false,
 published boolean NOT NULL DEFAULT false,
 finalized boolean NOT NULL DEFAULT false,
 CHECK(starts_at < cutoff AND cutoff <= ends_at),
 CHECK(first_prize + second_prize + third_prize = pool),
 CHECK(NOT published OR (approved AND funded AND cardinality(countries)>0 AND cardinality(tickers)>0)),
 CHECK(NOT finalized OR published),
 UNIQUE(kind, starts_at)
);

CREATE TABLE championship_entries (
 championship_id uuid NOT NULL REFERENCES championships(id),
 user_id uuid NOT NULL REFERENCES app_users(id),
 accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 country text NOT NULL,
 PRIMARY KEY(championship_id,user_id)
);

-- A relationship per qualifying championship. Settlement always reads the original bet.
CREATE VIEW championship_bets AS
 SELECT e.championship_id,b.*
 FROM championship_entries e JOIN championships c ON c.id=e.championship_id
 JOIN yolo_bets b ON b.user_id=e.user_id
 WHERE c.published AND b.entry_timestamp > e.accepted_at
 AND b.created_at > e.accepted_at AND b.created_at >= c.starts_at AND b.created_at < c.ends_at
 AND b.entry_timestamp >= c.starts_at AND b.expires_at <= c.cutoff
 AND extract(epoch FROM b.expires_at-b.entry_timestamp) BETWEEN c.min_seconds AND c.max_seconds
 AND b.ticker=ANY(c.tickers) AND b.entry_price>0 AND b.target_price>0
 AND b.entry_price<>b.target_price AND b.status <> 'cancelled';

CREATE FUNCTION protect_championship() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND OLD.published AND
    (OLD.finalized OR (to_jsonb(OLD)-'finalized') <> (to_jsonb(NEW)-'finalized')) THEN
    RAISE EXCEPTION 'Published terms are locked';
 END IF;
 IF NEW.first_prize IS NULL AND NEW.second_prize IS NULL AND NEW.third_prize IS NULL THEN
    NEW.second_prize := floor(NEW.pool * 0.25);
    NEW.third_prize := floor(NEW.pool * 0.15);
    NEW.first_prize := NEW.pool - NEW.second_prize - NEW.third_prize;
 END IF;
 IF NEW.finalized AND (TG_OP='INSERT' OR NOT OLD.published OR now()<NEW.ends_at OR EXISTS(
    SELECT FROM championship_bets WHERE championship_id=NEW.id
    AND (status NOT IN ('won','lost') OR score_delta IS NULL)
 )) THEN RAISE EXCEPTION 'Championship must be published, ended and settled'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lock_championship BEFORE INSERT OR UPDATE ON championships
 FOR EACH ROW EXECUTE FUNCTION protect_championship();
