#!/bin/sh
# Fetches the newest base backup that finished before RESTORE_TARGET_TIME from RESTORE_FROM_PREFIX
# into the empty PGDATA and marks it for recovery (infra/runbook.md, "Restore to a chosen minute").
# voice-entrypoint.sh then starts Postgres, which replays WAL up to the target and promotes.
set -eu

: "${RESTORE_FROM_PREFIX:?RESTORE_FROM_PREFIX is required: the prefix the old server archived to}"
case "$RESTORE_TARGET_TIME" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) ;;
  *) echo "voice-restore: RESTORE_TARGET_TIME must look like 2026-12-09T14:05:00Z (UTC)" >&2; exit 2 ;;
esac

# `backup-list --detail` prints a header line, then one backup per line; finish_time is UTC with a Z,
# so comparing it as text with the target orders them correctly.
backup=$(WALG_S3_PREFIX="$RESTORE_FROM_PREFIX" wal-g backup-list --detail 2>/dev/null | awk -v target="$RESTORE_TARGET_TIME" '
  NR == 1 { for (i = 1; i <= NF; i++) { if ($i == "backup_name") n = i; if ($i == "finish_time") f = i }; next }
  n && f && $f < target && $f > best { best = $f; name = $n }
  END { if (name != "") print name }')
if [ -z "$backup" ]; then
  echo "voice-restore: no base backup in $RESTORE_FROM_PREFIX finished before $RESTORE_TARGET_TIME" >&2
  exit 1
fi

echo "voice-restore: fetching $backup to recover to $RESTORE_TARGET_TIME" >&2
WALG_S3_PREFIX="$RESTORE_FROM_PREFIX" wal-g backup-fetch "$PGDATA" "$backup"
touch "$PGDATA/recovery.signal"
