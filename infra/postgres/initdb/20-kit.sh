#!/bin/sh
# Prototype only (docs/deployment/railway-prototype.md; infra/src/prototype.ts): with KIT_DB_PASSWORD
# set, the same server also holds DevResponse Kit's database, as a second database with its own login.
# Staging and production never set it, so there this does nothing. Runs once, when the data directory
# is first created, after 10-voice.sh.
#
# The two databases stay apart as the design asks (AGENTS.md, "Two databases"; design 6.4, NF-15):
# only the `kit` login may connect to `kit`, Voice's logins never can, and neither service is given
# the other's URL. The extensions the kit's schema uses are made here, as a superuser, in `public`
# (the kit's docker/postgres/init/01-extensions.sql).
set -eu
if [ -n "${KIT_DB_PASSWORD:-}" ]; then
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v pw="$KIT_DB_PASSWORD" <<'SQL'
CREATE ROLE kit LOGIN PASSWORD :'pw';
CREATE DATABASE kit OWNER kit;
REVOKE ALL ON DATABASE kit FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE kit TO kit;
\connect kit
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
SQL
  echo "voice-postgres: made the kit's database beside Voice's (prototype)" >&2
fi
