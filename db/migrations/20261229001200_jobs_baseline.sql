-- jobs: the queue every worker uses (pg-boss), and the event relay's bookkeeping.
--
-- pg-boss creates and upgrades its own tables inside schema pgboss on first start, connected as
-- voice_jobs. This migration only gives it the schema and the role, so a worker never needs rights
-- on any module's tables to use the queue. The foundation makes the role and makes every module's roles
-- members of it.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'voice_jobs') THEN
    CREATE ROLE voice_jobs NOLOGIN;
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION voice_jobs;
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT voice_jobs TO %I', current_user);
  END IF;
END
$$;

-- The relay reads every module's outbox (oldest unpublished first), hands each event to the
-- consumers that subscribe to its type, and marks it published. One row per module records how far
-- it has got, so a lag alert needs no scan.
CREATE TABLE voice.relay_state (
  module text PRIMARY KEY REFERENCES voice.modules (name),
  last_published_at timestamptz,
  last_event_id uuid,
  events_published bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.track_updated_at('voice.relay_state');

-- Which consumer listens to which event types ('calls.call.*.v1' style patterns). Each module declares
-- what it consumes in its code, and the relay writes those declarations here when it starts.
CREATE TABLE voice.subscriptions (
  consumer text NOT NULL CHECK (consumer ~ '^[a-z][a-z0-9_]*$'),
  pattern text NOT NULL CHECK (pattern ~ '^[a-z0-9_*]+(\.[a-z0-9_*]+)*$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, pattern)
);

-- The relay runs as each module's platform role in turn, and every module role is a member of
-- voice_jobs, so the bookkeeping is open to voice_jobs.
GRANT USAGE ON SCHEMA voice TO voice_jobs;
GRANT SELECT, INSERT, UPDATE ON voice.relay_state TO voice_jobs;
GRANT SELECT, INSERT, DELETE ON voice.subscriptions TO voice_jobs;
GRANT SELECT ON voice.modules TO voice_jobs;
