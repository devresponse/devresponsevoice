-- The database volume's report (design 13.4 "Detection"; contracts DATABASE_VOLUME;
-- docs/briefs/QUESTIONS.md Q44). voice-backup.sh runs it every round, as the superuser in the voice
-- database, with what the volume holds and its size, both checked there as whole numbers of bytes:
--
--   psql -v used="$(du -sxB1 /var/lib/postgresql | cut -f1)" -v size="$VOICE_VOLUME_BYTES" -f voice-volume-report.sql
--
-- An empty size (VOICE_VOLUME_BYTES unset, or not a number) is saved as unknown, so nothing pages and
-- the digest says why. It fails, reporting nothing, before the ops module that makes
-- ops.report_volume (db/migrations, the ops module).
SELECT ops.report_volume('postgres', :'used'::bigint, nullif(:'size', '')::bigint);
