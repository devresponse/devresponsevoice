#!/bin/sh
# Base backups and their retention (design 4.4, 7.7 "Backups"): a full base backup when the last
# one is older than VOICE_BACKUP_INTERVAL_SECONDS (a day), then `wal-g delete before FIND_FULL`
# of the moment VOICE_BACKUP_RETENTION_DAYS (30) ago, with --confirm. FIND_FULL keeps the base
# backup that moment needs, so every minute of the last 30 days stays restorable, and nothing older
# is kept unless an operator marks a backup permanent under a documented legal hold.
# Runs as the postgres user beside the server (voice-entrypoint.sh). A failed round is logged and
# retried at the next check; the archive of WAL segments goes on meanwhile.
set -u

check_every=${VOICE_BACKUP_CHECK_SECONDS:-600}
# On the volume but outside PGDATA, so a restored copy never inherits it (voice-entrypoint.sh makes it).
marker=/var/lib/postgresql/voice/last-backup

until pg_isready -q -h /var/run/postgresql; do sleep 2; done
# Recovery ends with a promotion; a base backup taken before it would belong to the old timeline.
while [ "$(psql -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" -d postgres -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" != "f" ]; do
  sleep 5
done

while true; do
  now=$(date -u +%s)
  last=$(cat "$marker" 2>/dev/null || echo 0)
  if [ $((now - last)) -ge "$VOICE_BACKUP_INTERVAL_SECONDS" ]; then
    echo "voice-backup: base backup starting" >&2
    if wal-g backup-push "$PGDATA"; then
      date -u +%s >"$marker"
      cutoff=$(date -u -d "@$((now - VOICE_BACKUP_RETENTION_DAYS * 86400))" +%Y-%m-%dT%H:%M:%SZ)
      echo "voice-backup: base backup done; deleting what no point after $cutoff needs" >&2
      wal-g delete before FIND_FULL "$cutoff" --confirm || echo "voice-backup: retention failed; retrying next round" >&2
    else
      echo "voice-backup: base backup failed; retrying in ${check_every}s" >&2
    fi
  fi
  sleep "$check_every"
done
