#!/bin/sh
# Starts Voice's Postgres with WAL-G archiving, and the daily base backup beside it (design 4.4, NF-17).
# With RESTORE_TARGET_TIME set and an empty data directory, it first restores the backup taken
# before that time and recovers to it (infra/runbook.md, "Restore to a chosen minute").
#
# Variables (infra/railway/project.ts sets them; the secret ones stay in Railway's secret store):
#   WALG_S3_PREFIX            where this server archives, such as s3://voice-backups-staging/walg
#   AWS_ENDPOINT, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY   the R2 bucket's S3 endpoint and token
#   WALG_PGP_KEY              the backups' OpenPGP key, armored (infra/QUESTIONS.md Q4)
#   WALG_PGP_KEY_PASSPHRASE   the private key's passphrase, set with it only during a restore
#   VOICE_BACKUPS=off         runs without archiving; only for local tests, never on Railway
#   VOICE_MAX_CONNECTIONS     connections Postgres accepts (200)
#   RESTORE_TARGET_TIME       a minute in UTC, such as 2026-12-09T14:05:00Z, to restore to
#   RESTORE_FROM_PREFIX       the prefix to restore from (the old server's WALG_S3_PREFIX)
set -eu

if [ "${1:-}" != "postgres" ]; then
  exec docker-entrypoint.sh "$@"
fi
shift

# Server settings are added to the arguments with `set --`, so values with spaces stay whole.
# VOICE_MAX_CONNECTIONS holds every copy's pools twice, as a deploy runs old and new copies side by side
# (infra/src/topology.ts connectionBudget; infra/runbook.md, "Connections").
set -- postgres -c wal_level=replica -c "max_connections=${VOICE_MAX_CONNECTIONS:-200}" "$@"
if [ "${VOICE_BACKUPS:-on}" = "off" ]; then
  echo "voice-postgres: VOICE_BACKUPS=off, archiving is disabled (local tests only)" >&2
  set -- "$@" -c archive_mode=off
else
  : "${WALG_S3_PREFIX:?WALG_S3_PREFIX is required: Voice never runs without backups (NF-17)}"
  set -- "$@" -c archive_mode=on -c "archive_command=/usr/local/bin/wal-g wal-push %p" \
    -c "archive_timeout=${VOICE_ARCHIVE_TIMEOUT_SECONDS}"
fi

mkdir -p "$PGDATA"
chown postgres:postgres "$PGDATA"
chmod 0700 "$PGDATA"
mkdir -p /var/lib/postgresql/voice
chown postgres:postgres /var/lib/postgresql/voice

if [ -n "${RESTORE_TARGET_TIME:-}" ] && [ ! -s "$PGDATA/PG_VERSION" ]; then
  gosu postgres voice-restore.sh
fi
if [ -f "$PGDATA/recovery.signal" ]; then
  : "${RESTORE_FROM_PREFIX:?RESTORE_FROM_PREFIX is required while recovering}"
  : "${RESTORE_TARGET_TIME:?RESTORE_TARGET_TIME is required while recovering}"
  target=$(printf '%s' "$RESTORE_TARGET_TIME" | sed 's/T/ /; s/Z$/+00/')
  # Recovery settings are passed for this start only, so they never outlive the recovery.
  set -- "$@" -c "restore_command=WALG_S3_PREFIX=${RESTORE_FROM_PREFIX} /usr/local/bin/wal-g wal-fetch %f %p" \
    -c "recovery_target_time=${target}" -c recovery_target_action=promote -c recovery_target_inclusive=true
fi

# Postgres and the backup loop run side by side. A stop signal becomes a fast shutdown of Postgres
# (SIGINT: it ends sessions instead of waiting for them, and archives the last segment on the way
# down), and the loop stops with it.
docker-entrypoint.sh "$@" &
pg=$!
trap 'kill -INT "$pg" 2>/dev/null || true' TERM INT

backup=""
if [ "${VOICE_BACKUPS:-on}" != "off" ]; then
  gosu postgres voice-backup.sh &
  backup=$!
fi

status=0
while kill -0 "$pg" 2>/dev/null; do
  wait "$pg" || status=$?
done
[ -n "$backup" ] && kill "$backup" 2>/dev/null || true
exit "$status"
