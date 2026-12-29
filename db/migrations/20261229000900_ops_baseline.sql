-- ops: vendor credentials, vendor routing and health, failover, monitoring and the running service
-- copies (db/README.md, "ops"). Worker role: runner. Mostly platform tables; credentials are the
-- organization's own keys.
--
-- Links out of this module: org_id into core.orgs (credentials only). trunk_id in
-- termination_credentials is a plain reference to core.trunks.
--
-- Events (ops.outbox): ops.credential.updated.v1, ops.vendor.switched.v1.

SELECT voice.create_module('ops');

CREATE TABLE ops.credentials (
  id text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  org_id text NOT NULL REFERENCES core.orgs (id),
  vendor text NOT NULL CHECK (vendor ~ '^[a-z][a-z0-9_]*$'),
  public_fields jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(public_fields) = 'object'),
  secret_ciphertext bytea NOT NULL,
  wrapped_data_key bytea NOT NULL,
  key_ref text NOT NULL,
  webhook_secret_ciphertext bytea,
  route_token text NOT NULL,
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'valid', 'invalid')),
  validated_at timestamptz,
  quota_told_at timestamptz,
  invalid_told_at timestamptz,
  carrier_told_at timestamptz,
  superseded_at timestamptz,
  removed_at timestamptz,
  -- The aggregate version of the credential's last ops.credential.updated.v1, across its versions: a
  -- new version's row starts one past the one it replaces, and each later event takes it up by one
  -- under the row's lock (credentials service.ts, credentialUpdated). `version` is the secret's.
  event_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version),
  UNIQUE (org_id, id, version)
);
CREATE UNIQUE INDEX credentials_current_per_vendor ON ops.credentials (org_id, vendor)
  WHERE superseded_at IS NULL AND removed_at IS NULL;
CREATE UNIQUE INDEX credentials_current_route_token ON ops.credentials (route_token)
  WHERE superseded_at IS NULL AND removed_at IS NULL;
CREATE INDEX credentials_route_token ON ops.credentials (route_token);
CREATE INDEX credentials_current_status ON ops.credentials (status, id)
  WHERE superseded_at IS NULL AND removed_at IS NULL;
SELECT voice.track_updated_at('ops.credentials');
SELECT voice.org_table('ops.credentials');

CREATE TABLE ops.termination_credentials (
  trunk_id text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  username text NOT NULL CHECK (username ~ '^[A-Za-z0-9_]+$'),
  password_ciphertext bytea,
  wrapped_data_key bytea,
  key_ref text,
  issued_at timestamptz NOT NULL,
  activated_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trunk_id, version),
  CHECK ((retired_at IS NULL) = (password_ciphertext IS NOT NULL AND wrapped_data_key IS NOT NULL AND key_ref IS NOT NULL))
);
CREATE UNIQUE INDEX termination_credentials_waiting ON ops.termination_credentials (trunk_id)
  WHERE activated_at IS NULL AND retired_at IS NULL;
CREATE UNIQUE INDEX termination_credentials_active ON ops.termination_credentials (trunk_id)
  WHERE activated_at IS NOT NULL AND retired_at IS NULL;
CREATE INDEX termination_credentials_due ON ops.termination_credentials (activated_at, trunk_id)
  WHERE activated_at IS NOT NULL AND retired_at IS NULL;
SELECT voice.track_updated_at('ops.termination_credentials');
SELECT voice.platform_table('ops.termination_credentials');

-- Which vendor adapter serves each dependency, in order, and which is active now.
CREATE TABLE ops.vendor_bindings (
  dependency text PRIMARY KEY CHECK (dependency ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  adapter_order text[] NOT NULL,
  levels jsonb NOT NULL,
  mode text NOT NULL CHECK (mode IN ('auto', 'manual')),
  active text NOT NULL,
  switched_at timestamptz,
  switched_by text,
  reason text,
  -- Taken up by every change (voice.track_version); a switch's event carries it as its version.
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vendor_bindings_manual_only CHECK (dependency NOT IN ('carrier.numbers', 'payments') OR mode = 'manual'),
  CONSTRAINT vendor_bindings_active_in_order CHECK (cardinality(adapter_order) >= 1 AND active = ANY (adapter_order)),
  CONSTRAINT vendor_bindings_active_is_live CHECK (jsonb_typeof(levels) = 'object' AND levels ->> active = 'live')
);
SELECT voice.track_updated_at('ops.vendor_bindings');
SELECT voice.track_version('ops.vendor_bindings');
SELECT voice.platform_table('ops.vendor_bindings');

-- The starting binding of every dependency (design 15.4): the order adapters are tried in, how far each
-- is built ('live' or only 'coded'), and the live one in use. Without a row, a dependency has no adapter.
-- The table forces row-level security on its owner too, so the rows are written as the platform role.
SET LOCAL ROLE voice_ops_platform;
INSERT INTO ops.vendor_bindings (dependency, adapter_order, levels, mode, active) VALUES
  ('voice.inbound', ARRAY['gpt-live', 'ultravox', 'elevenlabs'],
    '{"gpt-live": "live", "ultravox": "coded", "elevenlabs": "coded"}', 'auto', 'gpt-live'),
  ('voice.outbound', ARRAY['gpt-live', 'ultravox', 'elevenlabs'],
    '{"gpt-live": "live", "ultravox": "coded", "elevenlabs": "coded"}', 'auto', 'gpt-live'),
  ('carrier', ARRAY['twilio', 'telnyx'], '{"twilio": "live", "telnyx": "coded"}', 'auto', 'twilio'),
  ('carrier.numbers', ARRAY['twilio', 'telnyx'], '{"twilio": "live", "telnyx": "coded"}', 'manual', 'twilio'),
  ('email', ARRAY['ses', 'postmark'], '{"ses": "live", "postmark": "coded"}', 'auto', 'ses'),
  ('llm.jobs', ARRAY['openai', 'anthropic'], '{"openai": "live", "anthropic": "coded"}', 'auto', 'openai'),
  ('llm.chat', ARRAY['openai', 'anthropic'], '{"openai": "live", "anthropic": "coded"}', 'auto', 'openai'),
  ('embeddings', ARRAY['openai', 'cohere', 'voyage'],
    '{"openai": "live", "cohere": "coded", "voyage": "coded"}', 'auto', 'openai'),
  ('search.index', ARRAY['postgres', 'turbopuffer', 'kosha'],
    '{"postgres": "live", "turbopuffer": "coded", "kosha": "coded"}', 'auto', 'postgres'),
  ('storage', ARRAY['r2', 's3'], '{"r2": "live", "s3": "coded"}', 'auto', 'r2'),
  ('document.extraction', ARRAY['local', 'azure_di'], '{"local": "live", "azure_di": "coded"}', 'auto', 'local');
RESET ROLE;

CREATE TABLE ops.vendor_health (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  dependency text NOT NULL,
  adapter text NOT NULL,
  account_kind text NOT NULL,
  org_id text,
  credential_id text,
  ok boolean NOT NULL,
  failure_kind text CHECK (
    failure_kind IN ('unavailable', 'timeout', 'quota', 'rate_limited', 'auth', 'invalid_request', 'not_found')
  ),
  latency_ms integer NOT NULL CHECK (latency_ms >= 0),
  probe boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL,
  CONSTRAINT vendor_health_account CHECK (
    (account_kind = 'default' AND org_id IS NULL AND credential_id IS NULL)
    OR (account_kind = 'org' AND org_id IS NOT NULL AND credential_id IS NOT NULL)
  ),
  CONSTRAINT vendor_health_outcome CHECK (ok = (failure_kind IS NULL))
);
CREATE INDEX vendor_health_account_at ON ops.vendor_health (dependency, adapter, account_kind, credential_id, at DESC);
CREATE INDEX vendor_health_at ON ops.vendor_health (at);
SELECT voice.platform_table('ops.vendor_health', true);
SELECT voice.platform_may_purge('ops.vendor_health');

CREATE TABLE ops.failover_breakers (
  breaker_key text PRIMARY KEY,
  account_kind text NOT NULL CHECK (account_kind IN ('default', 'org')),
  dependency text,
  adapter text,
  credential_id text,
  opened_at timestamptz,
  counted_after_id bigint NOT NULL DEFAULT 0,
  failed_probes_in_a_row integer NOT NULL DEFAULT 0 CHECK (failed_probes_in_a_row >= 0),
  probes_in_flight timestamptz[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT failover_breakers_account CHECK (
    (account_kind = 'default' AND dependency IS NOT NULL AND adapter IS NOT NULL AND credential_id IS NULL)
    OR (account_kind = 'org' AND dependency IS NULL AND adapter IS NULL AND credential_id IS NOT NULL)
  )
);
SELECT voice.track_updated_at('ops.failover_breakers');
SELECT voice.platform_table('ops.failover_breakers');

-- Monitoring -----------------------------------------------------------------------------------------

-- Each background job reports here; an alert fires when one goes quiet. Workers report through the
-- ops interface (as voice_ops_platform), so the alert covers the event relays and the inbox worker too.
CREATE TABLE ops.dead_mans_switches (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]{0,62}$'),
  age_ms bigint NOT NULL DEFAULT 0 CHECK (age_ms >= 0),
  reported_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.platform_table('ops.dead_mans_switches');

CREATE FUNCTION ops.report_switch(switch_name text, switch_age_ms bigint DEFAULT 0) RETURNS void
  LANGUAGE sql SET search_path = pg_catalog
  AS $$
    INSERT INTO ops.dead_mans_switches (name, age_ms, reported_at)
    VALUES (switch_name, greatest(coalesce(switch_age_ms, 0), 0), now())
    ON CONFLICT (name) DO UPDATE SET age_ms = excluded.age_ms, reported_at = excluded.reported_at
  $$;
REVOKE ALL ON FUNCTION ops.report_switch(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.report_switch(text, bigint) TO voice_ops_platform;

CREATE TABLE ops.volume_reports (
  volume text PRIMARY KEY CHECK (volume ~ '^[a-z][a-z0-9_]{0,62}$'),
  used_bytes bigint NOT NULL CHECK (used_bytes >= 0),
  size_bytes bigint CHECK (size_bytes > 0),
  reported_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.platform_table('ops.volume_reports');

-- Saves one volume report (bytes in use, below 0 counts as 0; the volume's size, null when unknown),
-- timed by the database's clock. Called by the ops platform role, or by the Postgres image's backup
-- loop as the superuser (infra/postgres/voice-volume-report.sql).
CREATE FUNCTION ops.report_volume(volume_name text, volume_used_bytes bigint, volume_size_bytes bigint DEFAULT NULL)
  RETURNS void
  LANGUAGE sql SET search_path = pg_catalog
  AS $$
    INSERT INTO ops.volume_reports (volume, used_bytes, size_bytes, reported_at)
    VALUES (
      volume_name,
      greatest(coalesce(volume_used_bytes, 0), 0),
      CASE WHEN volume_size_bytes > 0 THEN volume_size_bytes END,
      now()
    )
    ON CONFLICT (volume) DO UPDATE
      SET used_bytes = excluded.used_bytes, size_bytes = excluded.size_bytes, reported_at = excluded.reported_at
  $$;
REVOKE ALL ON FUNCTION ops.report_volume(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.report_volume(text, bigint, bigint) TO voice_ops_platform;

CREATE TABLE ops.metric_points (
  period_start timestamptz NOT NULL,
  span_seconds integer NOT NULL CHECK (span_seconds IN (60, 3600)),
  metric text NOT NULL CHECK (metric ~ '^[a-z][a-z0-9_.]{0,127}$'),
  attributes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  value double precision NOT NULL CHECK (value >= 0),
  sum double precision,
  buckets bigint[],
  CHECK (period_start = date_trunc(CASE WHEN span_seconds = 60 THEN 'minute' ELSE 'hour' END, period_start, 'UTC')),
  CHECK ((sum IS NULL) = (buckets IS NULL))
);
CREATE INDEX metric_points_metric_period ON ops.metric_points (metric, period_start);
CREATE INDEX metric_points_span_period ON ops.metric_points (span_seconds, period_start);
SELECT voice.platform_table('ops.metric_points', true);
SELECT voice.platform_may_purge('ops.metric_points');

CREATE TABLE ops.alert_evaluator (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  holder text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  first_run_at timestamptz NOT NULL,
  last_run_at timestamptz NOT NULL
);
SELECT voice.platform_table('ops.alert_evaluator');

CREATE TABLE ops.alerts (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.:-]{0,127}$'),
  rule text NOT NULL,
  firing boolean NOT NULL,
  fired_at timestamptz NOT NULL,
  false_since timestamptz,
  resolved_at timestamptz,
  summary text NOT NULL,
  runbook text NOT NULL,
  fired_page_sent_at timestamptz,
  resolved_page_sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (firing OR resolved_at IS NOT NULL)
);
SELECT voice.track_updated_at('ops.alerts');
SELECT voice.platform_table('ops.alerts');

CREATE TABLE ops.probes (
  id text PRIMARY KEY,
  placed_at timestamptz NOT NULL,
  engine text NOT NULL,
  carrier text NOT NULL,
  ok boolean NOT NULL,
  failure text CHECK (failure ~ '^[a-z][a-z0-9_]{0,63}$'),
  latency_ms integer CHECK (latency_ms >= 0),
  call_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ok = (failure IS NULL))
);
CREATE INDEX probes_placed_at ON ops.probes (placed_at DESC);
SELECT voice.platform_table('ops.probes');

-- Running copies of the service, by worker role.
CREATE TABLE ops.instances (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('edge', 'runner', 'parser', 'chat', 'sms', 'email', 'inbox')),
  runtime text NOT NULL CHECK (runtime IN ('bun', 'node')),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX instances_last_seen ON ops.instances (last_seen_at);
SELECT voice.track_updated_at('ops.instances');
SELECT voice.platform_table('ops.instances');
