#!/usr/bin/env bash
# Applies db/migrations/*.sql in name order to the database in $DATABASE_URL, with the migrate command
# of packages/db (src/cli.ts): each file in one transaction, or none for a file whose first line is
# `-- voice:no-transaction`, under an advisory lock so two runs at once apply each file once, and
# recorded in voice.migrations with its checksum. A file already recorded is skipped; a recorded file
# that changed or disappeared, or a new file that sorts before an applied one, stops the run before
# anything is applied.
#
# With APP_LOGIN set, it then sets up that login as the app's (db/README.md, "The app login");
# APP_LOGIN_PASSWORD creates it, or sets its password, first.
#
# Needs Bun, or Node 24 (which runs the TypeScript directly), and the repository's node_modules.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${DATABASE_URL:-}" ]; then
  echo "apply.sh: set DATABASE_URL to the Voice database, as the user that owns it" >&2
  exit 2
fi
cli="$root/packages/db/src/cli.ts"
if command -v bun >/dev/null 2>&1; then
  exec bun "$cli" migrate
elif command -v node >/dev/null 2>&1; then
  exec node "$cli" migrate
else
  echo "apply.sh: needs bun or node 24 to run $cli" >&2
  exit 2
fi
