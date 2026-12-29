-- Foundation for every DevResponse Voice database (db/README.md, "Foundation").
--
-- Runs first in every database that holds any Voice module, so a module moved to its own database
-- gets the same helpers. It creates no business tables.
--
-- Roles. Every module has two NOLOGIN roles, created by voice.create_module:
--   voice_<module>           runs one organization's work: sees only rows whose org_id equals the
--                            transaction-local setting voice.org_id (forced row-level security).
--   voice_<module>_platform  runs work outside any organization (operator routes, cross-org jobs).
-- voice_none holds no privilege at all; every pooled connection starts in it, and each transaction
-- switches with SET LOCAL ROLE. Roles belong to the cluster, so creating them tolerates a repeat.

CREATE SCHEMA IF NOT EXISTS voice;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  CREATE ROLE voice_none NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
-- A migrating user that is not a superuser may run the app as itself in development, so its connections
-- may start in voice_none too (as for the module roles, voice.create_module).
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT voice_none TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  END IF;
END
$$;

-- The job queue's role (pg-boss, schema pgboss, made by the jobs migration): rows in pg-boss's tables
-- and the relay's bookkeeping, no DDL. No module role is a member, since pg-boss's tables hold every
-- organization's jobs with no row-level security. A module queues a job in the same transaction as its
-- change by switching the transaction to voice_jobs for the job's statements and back
-- (packages/jobs), which the app login may do: SET ROLE is checked against the login, not against
-- the role in force (voice.grant_app_login).
DO $$
BEGIN
  CREATE ROLE voice_jobs NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

-- core is the one module every other module may read (db/README.md, "Rules"). Every other module's
-- org role is a member of voice_core_reader, which reads one organization's core rows; its platform
-- role is a member of voice_core_reader_platform, which reads them all. Neither may write.
DO $$
BEGIN
  CREATE ROLE voice_core_reader NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
DO $$
BEGIN
  CREATE ROLE voice_core_reader_platform NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

-- Applied migrations, one row per file, per database.
CREATE TABLE IF NOT EXISTS voice.migrations (
  name text PRIMARY KEY,
  module text NOT NULL,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- The modules this database holds.
CREATE TABLE voice.modules (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]*$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The organization a transaction runs as, set with set_config('voice.org_id', id, true).
CREATE FUNCTION voice.current_org() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('voice.org_id', true), '') $$;

-- updated_at on every update.
CREATE FUNCTION voice.touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE FUNCTION voice.track_updated_at(t regclass) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  EXECUTE format(
    'CREATE TRIGGER touch_updated_at BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION voice.touch_updated_at()', t
  );
END
$$;

-- version goes up by one on every update. Events carry it, so a consumer can ignore an older event
-- that arrives after a newer one (db/README.md, "Events").
CREATE FUNCTION voice.bump_version() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END
$$;

CREATE FUNCTION voice.track_version(t regclass) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  EXECUTE format(
    'CREATE TRIGGER bump_version BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION voice.bump_version()', t
  );
END
$$;

-- The module a table belongs to is its schema.
CREATE FUNCTION voice.module_of(t regclass) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $$ SELECT n.nspname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = t $$;

-- Creates a module: its schema, its two roles, the schema grants, and its outbox and consumer tables.
CREATE FUNCTION voice.create_module(module text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  org_role text := 'voice_' || module;
  platform_role text := 'voice_' || module || '_platform';
  g record;
BEGIN
  IF module !~ '^[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'voice.create_module: bad module name %', module;
  END IF;
  BEGIN
    EXECUTE format('CREATE ROLE %I NOLOGIN', org_role);
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  BEGIN
    EXECUTE format('CREATE ROLE %I NOLOGIN', platform_role);
  EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
  END;
  -- A migrating user that is not a superuser may switch to the roles (to run the app as itself in
  -- development), without holding their rights itself.
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT %I, %I TO %I WITH INHERIT FALSE, SET TRUE', org_role, platform_role, current_user);
  END IF;

  EXECUTE format('CREATE SCHEMA %I', module);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I, %I', module, org_role, platform_role);
  EXECUTE format('GRANT USAGE ON SCHEMA voice TO %I, %I', org_role, platform_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION voice.current_org() TO %I, %I', org_role, platform_role);
  INSERT INTO voice.modules (name) VALUES (module);
  -- Roles belong to the cluster, and an earlier build made every module role a member of voice_jobs.
  -- Take any such membership away, whoever granted it: no module role may reach the job queue.
  FOR g IN
    SELECT m.rolname AS member, r.rolname AS role_name, gr.rolname AS grantor
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles gr ON gr.oid = am.grantor
     WHERE r.rolname IN ('voice_jobs', 'voice_jobs_owner') AND m.rolname IN (org_role, platform_role)
  LOOP
    EXECUTE format('REVOKE %I FROM %I GRANTED BY %I', g.role_name, g.member, g.grantor);
  END LOOP;
  IF module <> 'core' THEN
    EXECUTE format('GRANT voice_core_reader TO %I', org_role);
    EXECUTE format('GRANT voice_core_reader_platform TO %I', platform_role);
  END IF;

  -- The module's events, written in the same transaction as the change they describe
  -- (db/README.md, "Events"). The relay delivers them in commit order: `xid` is the writing
  -- transaction, and a row is read only once every transaction below it has ended
  -- (xid < pg_snapshot_xmin(pg_current_snapshot())), in (xid, id) order. It marks a row published once
  -- every consumer has passed it; published rows go after 7 days.
  EXECUTE format($sql$
    CREATE TABLE %1$I.outbox (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
      org_id text,
      type text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+\.v[0-9]+$'),
      aggregate_type text NOT NULL,
      aggregate_id text NOT NULL,
      aggregate_version bigint NOT NULL CHECK (aggregate_version >= 1),
      occurred_at timestamptz NOT NULL DEFAULT now(),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      published_at timestamptz,
      CONSTRAINT outbox_type_is_module CHECK (split_part(type, '.', 1) = %2$L)
    )$sql$, module, module);
  EXECUTE format('CREATE INDEX outbox_unpublished ON %I.outbox (xid, id) WHERE published_at IS NULL', module);
  EXECUTE format('CREATE INDEX outbox_published ON %I.outbox (published_at) WHERE published_at IS NOT NULL', module);
  EXECUTE format('CREATE INDEX outbox_aggregate ON %I.outbox (aggregate_type, aggregate_id, aggregate_version)', module);
  EXECUTE format(
    'CREATE TRIGGER outbox_notify AFTER INSERT ON %I.outbox FOR EACH STATEMENT EXECUTE FUNCTION voice.notify_outbox()',
    module
  );
  PERFORM voice.org_table(format('%I.outbox', module)::regclass, append_only => true);
  EXECUTE format('GRANT UPDATE (published_at), DELETE ON %I.outbox TO %I', module, platform_role);

  -- The newest version this module's outbox has given each aggregate. emit() raises it in the same
  -- transaction as the event (to the event's own version, or one past it when the event has none),
  -- so an aggregate's versions only go up, in commit order, whichever code path emits. Rows idle for
  -- 90 days go (relay purge); consumed_versions forgets sooner (30 days), so a restart at 1 is never
  -- taken for an old event.
  EXECUTE format($sql$
    CREATE TABLE %I.event_versions (
      org_id text,
      aggregate_type text NOT NULL,
      aggregate_id text NOT NULL,
      version bigint NOT NULL CHECK (version >= 1),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT event_versions_aggregate UNIQUE NULLS NOT DISTINCT (org_id, aggregate_type, aggregate_id)
    )$sql$, module);
  EXECUTE format('CREATE INDEX event_versions_updated ON %I.event_versions (updated_at)', module);
  PERFORM voice.org_table(format('%I.event_versions', module)::regclass);

  -- Events from other modules this module has applied: a repeat is skipped (at-least-once delivery).
  EXECUTE format($sql$
    CREATE TABLE %I.consumed_events (
      consumer text NOT NULL,
      event_id uuid NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (consumer, event_id)
    )$sql$, module);
  EXECUTE format('CREATE INDEX consumed_events_applied ON %I.consumed_events (applied_at)', module);
  PERFORM voice.platform_table(format('%I.consumed_events', module)::regclass);

  -- The newest version of each aggregate a consumer has applied: an older event of it (a late retry
  -- or a replayed dead letter) is recorded as consumed and not applied (consumeEvent).
  EXECUTE format($sql$
    CREATE TABLE %I.consumed_versions (
      consumer text NOT NULL,
      source_module text NOT NULL,
      org_id text,
      aggregate_type text NOT NULL,
      aggregate_id text NOT NULL,
      version bigint NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT consumed_versions_aggregate
        UNIQUE NULLS NOT DISTINCT (consumer, source_module, org_id, aggregate_type, aggregate_id)
    )$sql$, module);
  EXECUTE format('CREATE INDEX consumed_versions_updated ON %I.consumed_versions (updated_at)', module);
  PERFORM voice.platform_table(format('%I.consumed_versions', module)::regclass);
END
$$;

-- Wakes the relay: the runner LISTENs on voice_outbox and runs events.relay at once (packages/jobs
-- runner.ts, wakeOn). The payload is the module; Postgres folds a transaction's repeats of one channel
-- and payload into one notification, sent at commit.
CREATE FUNCTION voice.notify_outbox() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  PERFORM pg_notify('voice_outbox', TG_TABLE_SCHEMA);
  RETURN NULL;
END
$$;

-- An organization table: forced row-level security; voice_<module> reads and writes only its
-- organization's rows; voice_<module>_platform reads and writes all. A null org_id is the operator's.
CREATE FUNCTION voice.org_table(t regclass, append_only boolean DEFAULT false, org_column name DEFAULT 'org_id')
  RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  module text := voice.module_of(t);
  org_role text := 'voice_' || module;
  platform_role text := 'voice_' || module || '_platform';
  privileges text := CASE WHEN append_only THEN 'SELECT, INSERT' ELSE 'SELECT, INSERT, UPDATE, DELETE' END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = t AND attname = org_column AND NOT attisdropped) THEN
    RAISE EXCEPTION 'voice.org_table: % has no column %', t, org_column;
  END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format(
    'CREATE POLICY org_isolation ON %s TO %I USING (%I = voice.current_org()) WITH CHECK (%I = voice.current_org())',
    t, org_role, org_column, org_column
  );
  EXECUTE format('CREATE POLICY platform_all ON %s TO %I USING (true) WITH CHECK (true)', t, platform_role);
  EXECUTE format('GRANT %s ON %s TO %I, %I', privileges, t, org_role, platform_role);
END
$$;

-- A platform table: only voice_<module>_platform reaches it.
CREATE FUNCTION voice.platform_table(t regclass, append_only boolean DEFAULT false)
  RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  platform_role text := 'voice_' || voice.module_of(t) || '_platform';
  privileges text := CASE WHEN append_only THEN 'SELECT, INSERT' ELSE 'SELECT, INSERT, UPDATE, DELETE' END;
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY platform_all ON %s TO %I USING (true) WITH CHECK (true)', t, platform_role);
  EXECUTE format('GRANT %s ON %s TO %I', privileges, t, platform_role);
END
$$;

-- A core table other modules may read: one organization's rows for voice_core_reader, all rows for
-- voice_core_reader_platform. Called by the core module for each of its tables.
CREATE FUNCTION voice.core_readable(t regclass, org_column name DEFAULT 'org_id') RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  EXECUTE format(
    'CREATE POLICY core_reader ON %s FOR SELECT TO voice_core_reader USING (%I = voice.current_org())',
    t, org_column
  );
  EXECUTE format('CREATE POLICY core_reader_platform ON %s FOR SELECT TO voice_core_reader_platform USING (true)', t);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO voice_core_reader, voice_core_reader_platform', voice.module_of(t));
  EXECUTE format('GRANT SELECT ON %s TO voice_core_reader, voice_core_reader_platform', t);
END
$$;

-- An append-only organization table still needs its retention purge, done by the platform role.
CREATE FUNCTION voice.platform_may_purge(t regclass) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
BEGIN
  EXECUTE format('GRANT DELETE ON %s TO %I', t, 'voice_' || voice.module_of(t) || '_platform');
END
$$;

-- Every foreign key that crosses from one module into another. Only links into core are allowed
-- (db/README.md, "Rules"); each becomes a plain ID if the module moves to its own database.
CREATE VIEW voice.cross_module_links AS
SELECT
  fn.nspname::text AS from_module,
  fc.relname::text AS from_table,
  tn.nspname::text AS to_module,
  tc.relname::text AS to_table,
  con.conname::text AS constraint_name
FROM pg_constraint con
JOIN pg_class fc ON fc.oid = con.conrelid
JOIN pg_namespace fn ON fn.oid = fc.relnamespace
JOIN pg_class tc ON tc.oid = con.confrelid
JOIN pg_namespace tn ON tn.oid = tc.relnamespace
WHERE con.contype = 'f' AND fn.nspname <> tn.nspname;

-- Lets the app's login run the app (db/README.md, "The app login"). The app connects with
-- `-c role=voice_none` and switches each transaction to a module's role with SET LOCAL ROLE, and pg-boss
-- connects as voice_jobs_owner. Postgres checks those switches against the login, so the login is
-- granted each role WITH SET TRUE, INHERIT FALSE: it may become the role, and holds none of its
-- rights while it is itself. The login must be no superuser and own nothing in this database, so a
-- RESET ROLE or a query outside a transaction can do nothing. Safe to repeat; the migrate command
-- runs it after the migrations when APP_LOGIN is set, so roles of modules added later are granted too.
CREATE FUNCTION voice.grant_app_login(login name) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog
  AS $$
DECLARE
  r record;
  role_name text;
BEGIN
  SELECT rolsuper, rolbypassrls, rolcanlogin INTO r FROM pg_roles WHERE rolname = login;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'voice.grant_app_login: no role %', login;
  END IF;
  IF r.rolsuper OR r.rolbypassrls THEN
    RAISE EXCEPTION 'voice.grant_app_login: % is a superuser or bypasses row-level security; use a plain login', login;
  END IF;
  IF NOT r.rolcanlogin THEN
    RAISE EXCEPTION 'voice.grant_app_login: % cannot log in', login;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspowner = login::regrole)
     OR EXISTS (SELECT 1 FROM pg_class WHERE relowner = login::regrole)
     OR EXISTS (SELECT 1 FROM pg_proc WHERE proowner = login::regrole)
     OR EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = login::regrole) THEN
    RAISE EXCEPTION 'voice.grant_app_login: % owns objects in this database; the app login must own nothing', login;
  END IF;
  FOR role_name IN
    SELECT 'voice_none' UNION ALL SELECT 'voice_jobs' UNION ALL SELECT 'voice_jobs_owner'
    UNION ALL SELECT 'voice_' || name FROM voice.modules
    UNION ALL SELECT 'voice_' || name || '_platform' FROM voice.modules
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', role_name, login);
    END IF;
  END LOOP;
END
$$;
REVOKE EXECUTE ON FUNCTION voice.grant_app_login(name) FROM PUBLIC;
