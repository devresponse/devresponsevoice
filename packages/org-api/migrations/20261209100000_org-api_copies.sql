-- The running copies of the server, for `GET /v1/ops/health` (design 10.4 "Health", 13.4; briefs
-- QUESTIONS.md Q11). Each edge and runner copy writes its row when it starts and refreshes
-- `last_seen_at` on a short interval (src/heartbeat.ts); the route lists the copies seen lately. The
-- parser has no database, so its copies are never here. A platform table: only `voice_platform`
-- reads or writes it.

CREATE TABLE org_api_copies (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('edge', 'runner', 'parser')),
  runtime text NOT NULL CHECK (runtime IN ('bun', 'node')),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX org_api_copies_last_seen ON org_api_copies (last_seen_at);
SELECT voice_track_updated_at('org_api_copies');
SELECT voice_platform_table('org_api_copies');
