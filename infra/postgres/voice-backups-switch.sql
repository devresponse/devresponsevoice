-- The `backups` dead man's switch (design 13.4; contracts DEAD_MANS_SWITCHES.backups; infra
-- QUESTIONS.md Q14). voice-backup.sh runs it after a base backup and its `wal-g delete` both
-- succeeded, as the superuser in the voice database, with the list WAL-G gives:
--
--   psql -v list="$(wal-g backup-list --json --detail)" -f voice-backups-switch.sql
--
-- It reports the age of the oldest base backup kept, in milliseconds, from the moment that backup
-- started, by the database's clock (the one each report is timed by). A backup an operator marked
-- permanent under a legal hold is kept on purpose and doesn't count. It prints the age it reported,
-- or nothing when the list holds no other backup, and fails, reporting nothing, on a list it can't
-- read or before the migration that makes voice_report_dead_mans_switch.
WITH kept AS (
  SELECT (b ->> 'start_time')::timestamptz AS started
    FROM json_array_elements(:'list'::json) AS b
   WHERE NOT coalesce((b ->> 'is_permanent')::boolean, false)
), oldest AS (
  SELECT greatest(0, round(extract(epoch FROM now() - min(started)) * 1000))::bigint AS age_ms
    FROM kept
  HAVING count(*) > 0
)
SELECT age_ms, voice_report_dead_mans_switch('backups', age_ms) FROM oldest;
