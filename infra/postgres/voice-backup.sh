#!/bin/sh
# Base backups and their retention (design 4.4, 7.7 "Backups"): a full base backup when the last
# one is older than VOICE_BACKUP_INTERVAL_SECONDS (a day), then `wal-g delete before FIND_FULL`
# of the moment VOICE_BACKUP_RETENTION_DAYS (30) ago, with --confirm. FIND_FULL keeps the base
# backup that moment needs, so every minute of the last 30 days stays restorable, and nothing older
# is kept unless an operator marks a backup permanent under a documented legal hold.
# After both succeed it reports the `backups` dead man's switch (design 13.4): the age of the oldest
# base backup kept, written to the voice database (voice-backups-switch.sql). W1-OPS pages when no
# report came for 26 hours or the age passes 32 days, so a failed backup or delete reports nothing.
# Every round it also reports what the volume holds against its size (voice-volume-report.sql), and
# W1-OPS pages at 80% (docs/briefs/QUESTIONS.md Q44).
# Runs as the postgres user beside the server (voice-entrypoint.sh). A failed round is logged and
# retried at the next check; the archive of WAL segments goes on meanwhile.
set -u

check_every=${VOICE_BACKUP_CHECK_SECONDS:-600}
# On the volume but outside PGDATA, so a restored copy never inherits it (voice-entrypoint.sh makes it).
marker=/var/lib/postgresql/voice/last-backup

# Reports the switch, as the superuser over the socket. Fails, reporting nothing, when WAL-G can't
# list the backups or the database refuses, such as before the first migration made the function;
# the caller logs that and goes on. A statement timeout keeps a stuck report from holding the loop.
report_backups() {
  list=$(wal-g backup-list --json --detail) || return 1
  age=$(PGOPTIONS='-c statement_timeout=60s' psql -X -q -At -v ON_ERROR_STOP=1 -h /var/run/postgresql \
    -U "${POSTGRES_USER:-postgres}" -d voice -v list="$list" -f /usr/local/share/voice/voice-backups-switch.sql) || return 1
  age=${age%%|*}
  [ -n "$age" ] || return 1
  echo "voice-backup: reported the backups switch: the oldest base backup kept is ${age} ms old" >&2
}

# Reports what the volume holds, in bytes: every file under its mount (the data, the WAL and the
# marker), against VOICE_VOLUME_BYTES, the size given to the volume on Railway. A size that isn't a
# whole number of bytes is sent empty, saved as unknown: nothing pages, and the digest says why.
# Fails, reporting nothing, when du gives no number or the database refuses, such as before the
# first migration made the function; the caller logs that and goes on.
report_volume() {
  used=$(du -sxB1 /var/lib/postgresql 2>/dev/null | cut -f1)
  case $used in '' | *[!0-9]*) return 1 ;; esac
  size=${VOICE_VOLUME_BYTES:-}
  case $size in '' | *[!0-9]*) size= ;; esac
  [ "${#size}" -le 18 ] || size=
  PGOPTIONS='-c statement_timeout=60s' psql -X -q -At -v ON_ERROR_STOP=1 -h /var/run/postgresql \
    -U "${POSTGRES_USER:-postgres}" -d voice -v used="$used" -v size="$size" \
    -f /usr/local/share/voice/voice-volume-report.sql >/dev/null || return 1
}

until pg_isready -q -h /var/run/postgresql; do sleep 2; done
# Recovery ends with a promotion; a base backup taken before it would belong to the old timeline.
while [ "$(psql -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" -d postgres -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" != "f" ]; do
  sleep 5
done

while true; do
  report_volume || echo "voice-backup: could not report what the volume holds; after an hour without a report the digest says so" >&2
  now=$(date -u +%s)
  last=$(cat "$marker" 2>/dev/null || echo 0)
  if [ $((now - last)) -ge "$VOICE_BACKUP_INTERVAL_SECONDS" ]; then
    echo "voice-backup: base backup starting" >&2
    if wal-g backup-push "$PGDATA"; then
      # The round's start, not its end: backups, and the switch's reports, keep a daily rhythm
      # instead of drifting later by each backup's length (QUESTIONS.md Q14).
      echo "$now" >"$marker"
      cutoff=$(date -u -d "@$((now - VOICE_BACKUP_RETENTION_DAYS * 86400))" +%Y-%m-%dT%H:%M:%SZ)
      echo "voice-backup: base backup done; deleting what no point after $cutoff needs" >&2
      if wal-g delete before FIND_FULL "$cutoff" --confirm; then
        report_backups || echo "voice-backup: could not report the backups switch; it pages if no report comes for 26 hours" >&2
      else
        echo "voice-backup: retention failed; retrying next round, and the backups switch is not reported" >&2
      fi
    else
      echo "voice-backup: base backup failed; retrying in ${check_every}s" >&2
    fi
  fi
  sleep "$check_every"
done
