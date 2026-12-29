-- jobs: the queue every worker uses (pg-boss), and the event relay's bookkeeping.
--
-- pg-boss creates and upgrades its own tables inside schema pgboss on first start, and adds a table
-- for each queue it creates, so its own pool connects as the schema's owner, voice_jobs_owner. Every
-- other statement on the queue runs as voice_jobs, which may read and write pg-boss's rows and the
-- relay's bookkeeping but change no table: a job sent in a module's transaction switches to it for
-- pg-boss's statements and back (packages/jobs). No module role is a member of either, so a module's
-- own queries reach no other organization's jobs.

DO $$
BEGIN
  CREATE ROLE voice_jobs NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
DO $$
BEGIN
  CREATE ROLE voice_jobs_owner NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
-- A migrating user that is not a superuser must be able to SET ROLE to the owner before it creates the
-- schema for it and sets its default privileges, so the grant comes first.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT voice_jobs, voice_jobs_owner TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  END IF;
END
$$;
CREATE SCHEMA IF NOT EXISTS pgboss AUTHORIZATION voice_jobs_owner;
-- What pg-boss creates later (its tables, each queue's table, their sequences) is open to voice_jobs
-- for rows only. Functions and types are open to every role by default, and pg-boss's run as the
-- caller, so they need nothing more. Granted as the owner itself: a migrating user that is not a
-- superuser holds the owner's role without its privileges (INHERIT FALSE).
SET LOCAL ROLE voice_jobs_owner;
GRANT USAGE ON SCHEMA pgboss TO voice_jobs;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO voice_jobs;
ALTER DEFAULT PRIVILEGES IN SCHEMA pgboss
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO voice_jobs;
RESET ROLE;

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

-- The relay switches to voice_jobs for its bookkeeping (no module role is a member of it).
GRANT USAGE ON SCHEMA voice TO voice_jobs;
GRANT SELECT, INSERT, UPDATE ON voice.relay_state TO voice_jobs;
GRANT SELECT, INSERT, DELETE ON voice.subscriptions TO voice_jobs;
GRANT SELECT ON voice.modules TO voice_jobs;

-- Where each consumer has got in each module's outbox, in the relay's (xid, id) order: every row at
-- or before (xid, event_id) has been applied, skipped as not its type, or dead-lettered for it. A
-- consumer whose event fails is held here alone; the others go on (packages/jobs relay.ts).
CREATE TABLE voice.relay_cursors (
  consumer text NOT NULL CHECK (consumer ~ '^[a-z][a-z0-9_]*$'),
  module text NOT NULL REFERENCES voice.modules (name),
  xid xid8 NOT NULL,
  event_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, module)
);
SELECT voice.track_updated_at('voice.relay_cursors');

-- An event a consumer failed to apply, while it is retried: one attempt per relay run at most, the
-- next one no earlier than next_attempt_at (exponential backoff). The error is its name and a cut
-- message, never the event.
CREATE TABLE voice.relay_attempts (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  module text NOT NULL REFERENCES voice.modules (name),
  attempts integer NOT NULL CHECK (attempts >= 1),
  next_attempt_at timestamptz NOT NULL,
  last_error text NOT NULL,
  first_failed_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
SELECT voice.track_updated_at('voice.relay_attempts');

-- Events a consumer still failed after RELAY_MAX_ATTEMPTS: the consumer went on without them. The
-- event itself stays in its module's outbox (the purge keeps it while it is dead here) until it is
-- replayed or discarded (relay.ts replayDeadLetters, discardDeadLetter; job events.replay_dead_letter).
CREATE TABLE voice.relay_dead_letters (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  module text NOT NULL REFERENCES voice.modules (name),
  event_type text NOT NULL,
  org_id text,
  attempts integer NOT NULL,
  last_error text NOT NULL,
  status text NOT NULL DEFAULT 'dead' CHECK (status IN ('dead', 'replayed', 'discarded')),
  first_failed_at timestamptz NOT NULL,
  dead_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id),
  CHECK ((status = 'dead') = (resolved_at IS NULL))
);
CREATE INDEX relay_dead_letters_open ON voice.relay_dead_letters (module, dead_at) WHERE status = 'dead';
SELECT voice.track_updated_at('voice.relay_dead_letters');

GRANT SELECT, INSERT, UPDATE, DELETE ON voice.relay_cursors TO voice_jobs;
GRANT SELECT, INSERT, UPDATE, DELETE ON voice.relay_attempts TO voice_jobs;
GRANT SELECT, INSERT, UPDATE, DELETE ON voice.relay_dead_letters TO voice_jobs;
