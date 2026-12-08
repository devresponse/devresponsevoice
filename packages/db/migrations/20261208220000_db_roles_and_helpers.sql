-- Roles and the helpers every package's migrations use for row-level security (design 12, "Tenant
-- isolation": forced row-level security, SET LOCAL per transaction, separate database roles).
--
-- voice_app       runs an organization's work (withOrg): sees only rows whose org_id is the
--                 organization's, read from the transaction-local setting voice.org_id.
-- voice_platform  runs work outside any organization (withPlatform): operator routes, cross-org jobs,
--                 vendor bindings and health, operator events. Sees every row, through policies of its
--                 own rather than BYPASSRLS, which only a superuser may grant.
--
-- voice_none     the role every pooled connection starts in (createDatabase): it holds no privilege
--                 at all, so a query run outside withOrg or withPlatform is refused instead of running
--                 as the login user, who owns every table.
--
-- All three are NOLOGIN. The service logs in as the database's user and switches role inside each
-- transaction with SET LOCAL ROLE, so a superuser connection still runs under the policies. Roles
-- belong to the whole cluster, so creating them tolerates another database having done it first.

DO $$
BEGIN
  CREATE ROLE voice_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

DO $$
BEGIN
  CREATE ROLE voice_platform NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

DO $$
BEGIN
  CREATE ROLE voice_none NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

-- The user that runs the migrations is the one the service logs in as, and needs to SET ROLE to all three.
-- A superuser can already; another user gets membership here.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT voice_app, voice_platform, voice_none TO %I', current_user);
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO voice_app, voice_platform;

-- The organization a transaction runs as: set by withOrg with set_config('voice.org_id', id, true),
-- so it ends with the transaction. Null outside withOrg, where voice_app sees no organization's rows.
CREATE FUNCTION voice_current_org() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  SET search_path = pg_catalog
  AS $$ SELECT nullif(current_setting('voice.org_id', true), '') $$;

GRANT EXECUTE ON FUNCTION voice_current_org() TO voice_app, voice_platform;

-- Keeps updated_at on UPDATE.
CREATE FUNCTION voice_touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
  AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- Adds the updated_at trigger to a table.
CREATE FUNCTION voice_track_updated_at(t regclass) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  EXECUTE format(
    'CREATE TRIGGER voice_touch_updated_at BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION voice_touch_updated_at()',
    t
  );
END
$$;

-- Makes a table an organization table (packages/db/README.md, "Row-level security"):
-- * row-level security enabled and forced, so even the table's owner is filtered;
-- * voice_app reads and writes only the rows of its organization, and can't write a row for another;
-- * voice_platform reads and writes every row;
-- * both get SELECT, INSERT, UPDATE and DELETE, or SELECT and INSERT when append_only.
-- org_column names the organization column: org_id everywhere but orgs itself. A nullable org_id is
-- allowed: rows with null are the operator's, and only voice_platform sees them.
CREATE FUNCTION voice_org_table(t regclass, append_only boolean DEFAULT false, org_column name DEFAULT 'org_id')
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
DECLARE
  privileges text := CASE WHEN append_only THEN 'SELECT, INSERT' ELSE 'SELECT, INSERT, UPDATE, DELETE' END;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = t AND attname = org_column AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'voice_org_table: % has no column %', t, org_column;
  END IF;
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format(
    'CREATE POLICY voice_org_isolation ON %s TO voice_app USING (%I = voice_current_org()) WITH CHECK (%I = voice_current_org())',
    t, org_column, org_column
  );
  EXECUTE format('CREATE POLICY voice_platform_all ON %s TO voice_platform USING (true) WITH CHECK (true)', t);
  EXECUTE format('GRANT %s ON %s TO voice_app, voice_platform', privileges, t);
END
$$;

-- Makes a table the platform's alone: forced row-level security with a policy for voice_platform
-- only, and no grant to voice_app, so an organization's transaction can't reach it at all.
CREATE FUNCTION voice_platform_table(t regclass, append_only boolean DEFAULT false)
  RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
DECLARE
  privileges text := CASE WHEN append_only THEN 'SELECT, INSERT' ELSE 'SELECT, INSERT, UPDATE, DELETE' END;
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('CREATE POLICY voice_platform_all ON %s TO voice_platform USING (true) WITH CHECK (true)', t);
  EXECUTE format('GRANT %s ON %s TO voice_platform', privileges, t);
END
$$;

-- An append-only table still needs its retention purge: the platform deletes, the organization never.
-- voice_org_table(t, true) gives voice_app SELECT and INSERT only; this adds DELETE for voice_platform.
CREATE FUNCTION voice_platform_may_purge(t regclass) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  EXECUTE format('GRANT DELETE ON %s TO voice_platform', t);
END
$$;
