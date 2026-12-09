-- The database volume's newest report (design 13.4 "Detection"; contracts `DATABASE_VOLUME`;
-- docs/briefs/QUESTIONS.md Q44, decided by Yuri on 9 December 2026).
--
-- The Postgres image's backup loop measures what its volume holds every round (10 minutes): the bytes
-- the files under its mount take, the data, the WAL and the loop's marker. It reports them with the
-- volume's size, `VOICE_VOLUME_BYTES` on the postgres service, through voice_report_volume as the
-- superuser (infra/postgres/voice-volume-report.sql). One row per volume holds its newest report,
-- timed by the database's clock. W1-OPS pages while that report is at 80% of the size or more; with
-- no size, or no report for an hour, nothing pages and the digest says why.

CREATE TABLE volume_reports (
  volume text PRIMARY KEY CHECK (volume ~ '^[a-z][a-z0-9_]{0,62}$'),
  used_bytes bigint NOT NULL CHECK (used_bytes >= 0),
  size_bytes bigint CHECK (size_bytes > 0),
  reported_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice_platform_table('volume_reports');

-- Saves one report: the bytes in use (below 0 counts as 0) and the volume's size, null when unknown
-- (not set, or not above 0), with the database's time. Runs as its caller: voice_platform, or the
-- superuser of the Postgres image's backup loop.
CREATE FUNCTION voice_report_volume(volume_name text, volume_used_bytes bigint, volume_size_bytes bigint DEFAULT NULL)
  RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, public
  AS $$
    INSERT INTO volume_reports (volume, used_bytes, size_bytes, reported_at)
    VALUES (
      volume_name,
      greatest(coalesce(volume_used_bytes, 0), 0),
      CASE WHEN volume_size_bytes > 0 THEN volume_size_bytes END,
      now()
    )
    ON CONFLICT (volume) DO UPDATE
      SET used_bytes = excluded.used_bytes, size_bytes = excluded.size_bytes, reported_at = excluded.reported_at
  $$;

REVOKE ALL ON FUNCTION voice_report_volume(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION voice_report_volume(text, bigint, bigint) TO voice_platform;
