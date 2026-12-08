-- pg-boss's role and schema (design 4.4; packages/db SCHEMA.md, `pgboss.*`; packages/jobs QUESTIONS.md Q1).
--
-- voice_jobs  the role pg-boss's own connections run as (`-c role=voice_jobs`, src/runner.ts). It owns
--             the `pgboss` schema, where pg-boss creates and upgrades its tables when it starts, and
--             holds no privilege on any Voice table: pg-boss's connections touch only its own schema.
--             A job's work on Voice tables runs on the service's pool, inside withOrg or withPlatform.
--
-- NOLOGIN, like F2's roles: the service logs in as the database's user and starts each pg-boss
-- connection in voice_jobs. Roles belong to the whole cluster, so creating it tolerates another
-- database having done it first.

DO $$
BEGIN
  CREATE ROLE voice_jobs NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;

-- The user that runs the migrations is the one the service logs in as, and needs to SET ROLE to it.
DO $$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT voice_jobs TO %I', current_user);
  END IF;
END
$$;

CREATE SCHEMA pgboss AUTHORIZATION voice_jobs;
