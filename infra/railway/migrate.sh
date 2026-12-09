#!/bin/sh
# Railway's pre-deploy command for the edge and the runner: applies every package's pending migrations
# before the new copies start (packages/db runbook; an advisory lock makes a second run wait, then
# find nothing to do). The image runs Bun, or Node 24 when built with RUNTIME=node (design 7.1).
set -eu
cd /app
if command -v bun >/dev/null 2>&1; then
  exec bun packages/db/src/cli.ts migrate
fi
exec node packages/db/src/cli.ts migrate
