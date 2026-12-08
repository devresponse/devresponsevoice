-- The shared tables (design 20.5 F2), as packages/db/SCHEMA.md specifies them. Later changes to these
-- tables go through a change request to F2 (design 20.3.2).

-- Organizations ----------------------------------------------------------------------------------------

CREATE TABLE orgs (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  name text NOT NULL,
  timezone text NOT NULL,
  locale text NOT NULL,
  outbound_enabled_at timestamptz,
  outbound_terms_version text,
  outbound_route_order text[],
  auto_callback boolean NOT NULL DEFAULT true,
  backup_number text CHECK (backup_number ~ '^\+[1-9][0-9]{1,14}$'),
  safety_net_mode text NOT NULL DEFAULT 'voicemail' CHECK (safety_net_mode IN ('forward', 'voicemail', 'message')),
  recording_retention_days integer CHECK (recording_retention_days > 0),
  transcript_retention_days integer CHECK (transcript_retention_days > 0),
  operator_suspended_at timestamptz,
  kit_status text NOT NULL DEFAULT 'active' CHECK (kit_status IN ('active', 'suspended', 'deleted')),
  kit_status_at timestamptz,
  kit_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orgs_forward_needs_backup_number CHECK (safety_net_mode <> 'forward' OR backup_number IS NOT NULL)
);
SELECT voice_track_updated_at('orgs');
-- voice_app sees only its own organization's row, changes only its settings, and never creates or
-- removes one: the operator enables Voice for an organization, and the purge removes it (6.4). The
-- name, the suspension and the kit's status belong to the operator and the organization sync.
ALTER TABLE orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orgs FORCE ROW LEVEL SECURITY;
CREATE POLICY voice_org_isolation ON orgs TO voice_app
  USING (id = voice_current_org()) WITH CHECK (id = voice_current_org());
CREATE POLICY voice_platform_all ON orgs TO voice_platform USING (true) WITH CHECK (true);
GRANT SELECT ON orgs TO voice_app;
GRANT UPDATE (
  timezone, locale, outbound_enabled_at, outbound_terms_version, outbound_route_order, auto_callback,
  backup_number, safety_net_mode, recording_retention_days, transcript_retention_days
) ON orgs TO voice_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON orgs TO voice_platform;

-- Agents, trunks, numbers, contacts ---------------------------------------------------------------------

CREATE TABLE agents (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  name text NOT NULL,
  voices jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(voices) = 'object'),
  languages text[] NOT NULL DEFAULT '{}',
  greeting text,
  greeting_upload_id text,
  extra_instructions text,
  transfer_targets jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(transfer_targets) = 'array'),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
SELECT voice_track_updated_at('agents');
SELECT voice_org_table('agents');

CREATE TABLE trunks (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs (id),
  carrier text NOT NULL,
  carrier_trunk_id text NOT NULL,
  origination jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(origination) = 'array'),
  termination_uri text,
  credential_id text NOT NULL,
  disaster_recovery_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (carrier, carrier_trunk_id)
);
SELECT voice_track_updated_at('trunks');
SELECT voice_org_table('trunks');

CREATE TABLE phone_numbers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  agent_id text,
  e164 text NOT NULL UNIQUE CHECK (e164 ~ '^\+[1-9][0-9]{1,14}$'),
  carrier text NOT NULL,
  carrier_number_id text NOT NULL,
  credential_id text NOT NULL,
  trunk_id text REFERENCES trunks (id),
  verified_caller_id_on text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (carrier, carrier_number_id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id)
);
SELECT voice_track_updated_at('phone_numbers');
SELECT voice_org_table('phone_numbers');

CREATE TABLE contacts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  e164 text CHECK (e164 ~ '^\+[1-9][0-9]{1,14}$'),
  name text,
  email text,
  timezone text,
  locale text,
  blocked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX contacts_org_e164 ON contacts (org_id, e164) WHERE e164 IS NOT NULL;
SELECT voice_track_updated_at('contacts');
SELECT voice_org_table('contacts');

-- Calls -------------------------------------------------------------------------------------------------
-- A call is deleted for good (10.4 "Calls"; 12: "immediately for calls"): its legs, turns, state and
-- commands go with it; its usage stays 7 years without the link (12).

CREATE TABLE calls (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  agent_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  from_number text,
  to_number text NOT NULL,
  phone_number_id text,
  engine text NOT NULL,
  engine_call_id text,
  carrier text,
  carrier_call_id text,
  route text,
  credential_id text,
  credential_version integer,
  task_id text,
  status text NOT NULL CHECK (status ~ '^[a-z][a-z0-9_]*$'),
  outcome text CHECK (outcome ~ '^[a-z][a-z0-9_]*$'),
  started_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz,
  billed_seconds integer NOT NULL DEFAULT 0 CHECK (billed_seconds >= 0),
  recording_key text,
  summary text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id),
  -- Releasing a number never fails on the calls it took.
  FOREIGN KEY (org_id, phone_number_id) REFERENCES phone_numbers (org_id, id) ON DELETE SET NULL (phone_number_id),
  CONSTRAINT calls_outbound_has_task CHECK (direction = 'inbound' OR task_id IS NOT NULL),
  CONSTRAINT calls_inbound_has_no_task_or_route CHECK (direction = 'outbound' OR (task_id IS NULL AND route IS NULL)),
  CONSTRAINT calls_credential_with_version CHECK ((credential_id IS NULL) = (credential_version IS NULL))
);
CREATE INDEX calls_org_started ON calls (org_id, started_at DESC);
CREATE UNIQUE INDEX calls_engine_call ON calls (engine, engine_call_id) WHERE engine_call_id IS NOT NULL;
CREATE INDEX calls_carrier_call ON calls (carrier, carrier_call_id) WHERE carrier_call_id IS NOT NULL;
CREATE INDEX calls_org_task ON calls (org_id, task_id) WHERE task_id IS NOT NULL;
SELECT voice_track_updated_at('calls');
SELECT voice_org_table('calls');

CREATE TABLE call_attempt_legs (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  call_id text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 1),
  route text NOT NULL,
  credential_id text,
  credential_version integer,
  engine_call_id text,
  carrier_call_id text,
  failure_class text CHECK (failure_class IN ('pre_ring', 'config', 'auth', 'rate_limited')),
  failure_kind text CHECK (
    failure_kind IN ('unavailable', 'timeout', 'quota', 'rate_limited', 'auth', 'invalid_request', 'not_found')
  ),
  detail text,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  UNIQUE (call_id, seq),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_attempt_legs_credential_with_version CHECK ((credential_id IS NULL) = (credential_version IS NULL))
);
SELECT voice_org_table('call_attempt_legs');

CREATE TABLE call_turns (
  org_id text NOT NULL,
  call_id text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 0),
  speaker text NOT NULL CHECK (speaker IN ('caller', 'agent')),
  text text NOT NULL,
  at_ms integer NOT NULL CHECK (at_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (call_id, seq),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE
);
SELECT voice_org_table('call_turns', true);
SELECT voice_platform_may_purge('call_turns');

CREATE TABLE call_state (
  call_id text PRIMARY KEY,
  org_id text NOT NULL,
  holder text,
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  lease_until timestamptz,
  state jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE
);
CREATE INDEX call_state_lease ON call_state (lease_until) WHERE holder IS NOT NULL;
SELECT voice_track_updated_at('call_state');
SELECT voice_org_table('call_state');

CREATE TABLE call_commands (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  call_id text NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*$'),
  payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK (status ~ '^[a-z][a-z0-9_]*$'),
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE
);
CREATE INDEX call_commands_pending ON call_commands (call_id, created_at) WHERE status = 'pending';
SELECT voice_track_updated_at('call_commands');
SELECT voice_org_table('call_commands');

-- Usage, events, audit ------------------------------------------------------------------------------------

CREATE TABLE usage (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL REFERENCES orgs (id),
  kind text NOT NULL CHECK (kind IN ('voice_in_seconds', 'voice_out_seconds', 'transfers', 'sms', 'amd')),
  quantity bigint NOT NULL CHECK (quantity >= 0),
  call_id text,
  vendor text NOT NULL,
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id)
);
CREATE INDEX usage_org_at ON usage (org_id, at);
SELECT voice_org_table('usage', true);
SELECT voice_platform_may_purge('usage');

-- The ID is an identity column rather than a bigserial: the same bigint sequence (8), and an insert
-- needs no separate grant on the sequence.
CREATE TABLE events (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  org_id text REFERENCES orgs (id),
  type text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  payload jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_org_id ON events (org_id, id);
CREATE INDEX events_at ON events (at);
SELECT voice_org_table('events', true);
SELECT voice_platform_may_purge('events');

CREATE TABLE audit_log (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  actor_source text NOT NULL,
  act_as boolean NOT NULL DEFAULT false,
  method text NOT NULL CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE')),
  route text NOT NULL,
  target_id text,
  status integer NOT NULL CHECK (status BETWEEN 100 AND 599),
  request_id text
);
CREATE INDEX audit_log_org_at ON audit_log (org_id, at DESC);
SELECT voice_org_table('audit_log', true);
SELECT voice_platform_may_purge('audit_log');

-- Vendors -------------------------------------------------------------------------------------------------

CREATE TABLE vendor_bindings (
  dependency text PRIMARY KEY CHECK (
    dependency IN (
      'voice.inbound', 'voice.outbound', 'carrier', 'carrier.numbers', 'outbound.routes', 'email', 'llm.jobs',
      'embeddings', 'search.index', 'storage', 'payments', 'document.extraction'
    )
  ),
  adapter_order text[] NOT NULL,
  levels jsonb NOT NULL,
  mode text NOT NULL CHECK (mode IN ('auto', 'manual')),
  active text NOT NULL,
  switched_at timestamptz,
  switched_by text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vendor_bindings_manual_only CHECK (dependency NOT IN ('carrier.numbers', 'payments') OR mode = 'manual'),
  CONSTRAINT vendor_bindings_active_in_order CHECK (cardinality(adapter_order) >= 1 AND active = ANY (adapter_order)),
  CONSTRAINT vendor_bindings_active_is_live CHECK (jsonb_typeof(levels) = 'object' AND levels ->> active = 'live')
);
SELECT voice_track_updated_at('vendor_bindings');
SELECT voice_platform_table('vendor_bindings');

CREATE TABLE vendor_health (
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
CREATE INDEX vendor_health_account_at ON vendor_health (dependency, adapter, account_kind, credential_id, at DESC);
CREATE INDEX vendor_health_at ON vendor_health (at);
SELECT voice_platform_table('vendor_health', true);
SELECT voice_platform_may_purge('vendor_health');

-- Deletions ---------------------------------------------------------------------------------------------

-- No foreign key to orgs: an organization's purge record outlives the organization (7.7).
CREATE TABLE deletions (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  subject text NOT NULL CHECK (subject IN ('knowledge_document', 'org')),
  subject_id text NOT NULL,
  actor text NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'verified', 'failed')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  stores jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(stores) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deletions_org_subject CHECK (subject <> 'org' OR subject_id = org_id),
  CONSTRAINT deletions_verified_at CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX deletions_org_requested ON deletions (org_id, requested_at DESC);
SELECT voice_track_updated_at('deletions');
SELECT voice_org_table('deletions');
-- The rows are the deletion record (7.7): an organization's work may write and update them, never delete.
REVOKE DELETE ON deletions FROM voice_app;
