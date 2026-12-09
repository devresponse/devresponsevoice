#!/bin/sh
# Runs once, when the data directory is first created (the image's docker-entrypoint-initdb.d).
# Makes Voice's database and the login the services use, which is not a superuser: it may create
# the service roles the migrations add (packages/db runbook), and owns the database. pgvector is
# created here, as a superuser, because W1-KNOW's tables need it (design 4.4).
set -eu
: "${VOICE_DB_PASSWORD:?VOICE_DB_PASSWORD is required: the password of the voice login}"
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v pw="$VOICE_DB_PASSWORD" <<'SQL'
CREATE ROLE voice LOGIN CREATEROLE PASSWORD :'pw';
CREATE DATABASE voice OWNER voice;
\connect voice
CREATE EXTENSION IF NOT EXISTS vector;
SQL
