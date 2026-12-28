#!/usr/bin/env bash
# Applies db/migrations/*.sql in name order to the database in $DATABASE_URL (or psql's PG* settings).
# Each file runs in one transaction and is recorded in voice.migrations with its checksum; a file
# already recorded is skipped, and a recorded file whose checksum changed stops the run.
set -euo pipefail
dir="$(cd "$(dirname "$0")/migrations" && pwd)"
query=(psql -X -q -v ON_ERROR_STOP=1 -tA ${DATABASE_URL:+"$DATABASE_URL"})
apply=(psql -X -q -v ON_ERROR_STOP=1 -o /dev/null ${DATABASE_URL:+"$DATABASE_URL"})

has_table=$("${query[@]}" -c "SELECT to_regclass('voice.migrations') IS NOT NULL")
for file in "$dir"/*.sql; do
  name="$(basename "$file" .sql)"
  module="$(echo "$name" | cut -d_ -f2)"
  sum="$(sha256sum "$file" | cut -d' ' -f1)"
  if [ "$has_table" = "t" ]; then
    recorded=$("${query[@]}" -c "SELECT checksum FROM voice.migrations WHERE name = '$name'")
    if [ -n "$recorded" ]; then
      if [ "$recorded" != "$sum" ]; then echo "checksum changed: $name" >&2; exit 1; fi
      continue
    fi
  fi
  echo "applying $name"
  "${apply[@]}" --single-transaction \
    -f "$file" \
    -c "INSERT INTO voice.migrations (name, module, checksum) VALUES ('$name', '$module', '$sum')"
  has_table=t
done
echo "done"
