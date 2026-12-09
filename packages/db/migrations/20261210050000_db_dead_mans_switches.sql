-- Dead man's switches (design 13.4 "Detection"; contracts `DEAD_MANS_SWITCHES`, QUESTIONS.md Q269).
--
-- Each switch's owner reports it with voice_report_dead_mans_switch, through packages/db's
-- `reportDeadMansSwitch` or, from the Postgres image's backup loop, by SQL: a beat, or the age of the
-- oldest thing waiting. One row per switch holds its newest report, timed by the database's clock,
-- the one every copy and the Postgres image share. W1-OPS reads the table every minute and pages
-- when a report is older than the switch's `staleAfterMs` or its age passes `maxAgeMs`. A switch that
-- never reported has no row, which W1-OPS treats as stale once the service has run that long.

CREATE TABLE dead_mans_switches (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]{0,62}$'),
  age_ms bigint NOT NULL DEFAULT 0 CHECK (age_ms >= 0),
  reported_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice_platform_table('dead_mans_switches');

-- Saves one report: the switch's age in milliseconds (0 for a beat; below 0, which only two clocks
-- can give, counts as 0) and the database's time. Runs as its caller: voice_platform, or the
-- superuser of the Postgres image's backup loop.
CREATE FUNCTION voice_report_dead_mans_switch(switch_name text, switch_age_ms bigint DEFAULT 0)
  RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, public
  AS $$
    INSERT INTO dead_mans_switches (name, age_ms, reported_at)
    VALUES (switch_name, greatest(coalesce(switch_age_ms, 0), 0), now())
    ON CONFLICT (name) DO UPDATE SET age_ms = excluded.age_ms, reported_at = excluded.reported_at
  $$;

REVOKE ALL ON FUNCTION voice_report_dead_mans_switch(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION voice_report_dead_mans_switch(text, bigint) TO voice_platform;
