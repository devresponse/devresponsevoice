#!/bin/sh
# Railway's pre-deploy command for the edge and the runner: applies the pending migrations of db/migrations
# before the new copies start (packages/db runbook; an advisory lock makes a second run wait, then
# find nothing to do). The image runs Bun, or Node 24 when built with RUNTIME=node (design 7.1).
#
# Railway starts services in no order, so on a project's first deploy (the prototype's, or a new
# environment's) Postgres may still be starting. While the database can't be reached yet, the
# migration is tried again every 5 seconds (MIGRATE_RETRY_SECONDS) for up to MIGRATE_WAIT_SECONDS (180); any other failure
# stops the deploy at once.
set -u
cd "${MIGRATE_APP_DIR:-/app}"
if command -v bun >/dev/null 2>&1; then runtime=bun; else runtime=node; fi
wait_seconds="${MIGRATE_WAIT_SECONDS:-180}"
retry_seconds="${MIGRATE_RETRY_SECONDS:-5}"
waited=0
log="$(mktemp)"
while :; do
  if "$runtime" packages/db/src/cli.ts migrate >"$log" 2>&1; then
    cat "$log"
    exit 0
  fi
  if [ "$waited" -ge "$wait_seconds" ] ||
    ! grep -qE 'ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|the database system is (starting up|shutting down)' "$log"; then
    cat "$log" >&2
    exit 1
  fi
  echo "migrate: the database isn't reachable yet; trying again in ${retry_seconds} s (${waited} s of ${wait_seconds} s)" >&2
  sleep "$retry_seconds"
  waited=$((waited + retry_seconds))
done
