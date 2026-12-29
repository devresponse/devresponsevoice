-- calls: phone calls in and out, voicemails, callback requests, outbound call tasks and caller
-- verification (db/README.md, "calls"). Worker role: runner.
--
-- Links out of this module: org_id into core.orgs; contact_id into core.contacts; agent_id and
-- phone_number_id into core. Nothing outside calls points in here: other modules keep a call as
-- source_module = 'calls' and source_id = the call's ID.
--
-- Events (calls.outbox), internal: calls.call.deleted.v1 ({call_id, contact_id}),
-- calls.voicemail.received.v1 (a safety-net voicemail imported; the import's payload names message_id,
-- the voicemail's own ID), calls.voicemail.handled.v1 (marked handled or new again in /v1/messages),
-- calls.callback.requested.v1, calls.callback.handled.v1, calls.task.updated.v1.
-- Public events (customer webhooks and the stream) reach this outbox through the webhooks module's
-- event sink as calls.<type>.v1: calls.call.started.v1, calls.call.updated.v1, calls.call.turn.v1,
-- calls.call.transfer_failed.v1, calls.call.ended.v1, calls.message.created.v1,
-- calls.consent.changed.v1, calls.call_task.updated.v1, calls.call_task.completed.v1,
-- calls.call_task.skipped.v1.

SELECT voice.create_module('calls');

-- An organization's settings for calls.
CREATE TABLE calls.org_settings (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  auto_callback boolean NOT NULL DEFAULT true,
  backup_number text CHECK (backup_number ~ '^\+[1-9][0-9]{1,14}$'),
  safety_net_mode text NOT NULL DEFAULT 'voicemail' CHECK (safety_net_mode IN ('forward', 'voicemail', 'message')),
  recording_retention_days integer CHECK (recording_retention_days > 0),
  transcript_retention_days integer CHECK (transcript_retention_days > 0),
  outbound_enabled_at timestamptz,
  outbound_terms_version text,
  outbound_route_order text[],
  outbound_window jsonb CHECK (outbound_window IS NULL OR jsonb_typeof(outbound_window) = 'object'),
  outbound_calls_at_once integer CHECK (outbound_calls_at_once > 0),
  outbound_calls_per_day integer CHECK (outbound_calls_per_day > 0),
  outbound_minutes_percent double precision CHECK (outbound_minutes_percent BETWEEN 0 AND 100),
  outbound_leave_voicemail boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT org_settings_forward_needs_backup_number CHECK (safety_net_mode <> 'forward' OR backup_number IS NOT NULL)
);
SELECT voice.track_updated_at('calls.org_settings');
SELECT voice.org_table('calls.org_settings');

-- Outbound call tasks: a call to make, with its attempts. Created before its calls.
CREATE TABLE calls.tasks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  contact_id text NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{1,14}$'),
  purpose text NOT NULL,
  goal text NOT NULL CHECK (length(btrim(goal)) > 0),
  subject_ref jsonb CHECK (subject_ref IS NULL OR jsonb_typeof(subject_ref) = 'object'),
  source_module text,
  source_id text,
  campaign_id text,
  not_before timestamptz NOT NULL,
  not_after timestamptz,
  allow_transfer boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('held', 'scheduled', 'in_progress', 'done', 'expired', 'not_callable', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  route_failures integer NOT NULL DEFAULT 0 CHECK (route_failures >= 0),
  next_attempt_at timestamptz,
  last_attempt_at timestamptz,
  last_attempt_outcome text,
  last_reason text,
  last_call_id text,
  agent_outcome text,
  agent_call_id text,
  claimed_at timestamptz,
  note text,
  outcome text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id),
  CONSTRAINT tasks_scheduled_has_time CHECK ((status = 'scheduled') = (next_attempt_at IS NOT NULL)),
  CONSTRAINT tasks_claim_only_in_progress CHECK (
    status = 'in_progress' OR (claimed_at IS NULL AND agent_outcome IS NULL AND agent_call_id IS NULL)
  ),
  CONSTRAINT tasks_source_pair CHECK ((source_module IS NULL) = (source_id IS NULL))
);
CREATE INDEX tasks_due ON calls.tasks (next_attempt_at) WHERE status = 'scheduled';
CREATE INDEX tasks_org_created ON calls.tasks (org_id, created_at DESC, id DESC);
-- GET /v1/call-tasks?status=: the organization's tasks of one status, newest first.
CREATE INDEX tasks_org_status_created ON calls.tasks (org_id, status, created_at DESC);
CREATE INDEX tasks_open_phone ON calls.tasks (org_id, phone) WHERE status IN ('held', 'scheduled', 'in_progress');
SELECT voice.track_updated_at('calls.tasks');
SELECT voice.track_version('calls.tasks');
SELECT voice.org_table('calls.tasks');

-- Calls -----------------------------------------------------------------------------------------------
-- A call is deleted for good when its retention ends or on request: its legs, turns, state, commands,
-- engine events and verification go with it, and calls.call.deleted.v1 tells every other module.

CREATE TABLE calls.calls (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  agent_id text NOT NULL,
  contact_id text,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  from_number text CHECK (from_number ~ '^\+[1-9][0-9]{1,14}$'),
  to_number text NOT NULL CHECK (to_number ~ '^\+[1-9][0-9]{1,14}$'),
  phone_number_id text,
  task_id text,
  engine text NOT NULL,
  engine_call_id text,
  carrier text,
  carrier_call_id text,
  route text,
  credential_id text,
  credential_version integer,
  status text NOT NULL CHECK (status ~ '^[a-z][a-z0-9_]*$'),
  outcome text CHECK (outcome ~ '^[a-z][a-z0-9_]*$'),
  started_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  ended_at timestamptz,
  billed_seconds integer NOT NULL DEFAULT 0 CHECK (billed_seconds >= 0),
  recording_key text,
  summary text,
  archived_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES core.agents (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  FOREIGN KEY (org_id, phone_number_id) REFERENCES core.phone_numbers (org_id, id) ON DELETE SET NULL (phone_number_id),
  FOREIGN KEY (org_id, task_id) REFERENCES calls.tasks (org_id, id),
  CONSTRAINT calls_outbound_has_task CHECK (direction = 'inbound' OR task_id IS NOT NULL),
  CONSTRAINT calls_inbound_has_no_task_or_route CHECK (direction = 'outbound' OR (task_id IS NULL AND route IS NULL)),
  CONSTRAINT calls_credential_with_version CHECK ((credential_id IS NULL) = (credential_version IS NULL))
);
CREATE INDEX calls_org_started ON calls.calls (org_id, started_at DESC, id DESC);
-- The default list hides archived calls.
CREATE INDEX calls_org_unarchived_started ON calls.calls (org_id, started_at DESC, id DESC) WHERE archived_at IS NULL;
CREATE INDEX calls_org_contact ON calls.calls (org_id, contact_id, started_at DESC) WHERE contact_id IS NOT NULL;
-- The other party's number of a call no contact has yet, for linking a contact added later
-- (calls consumer of core.contact.*.v1, modules/calls/runner/src/consumers.ts).
CREATE INDEX calls_org_unlinked_number
  ON calls.calls (org_id, (CASE direction WHEN 'inbound' THEN from_number ELSE to_number END))
  WHERE contact_id IS NULL;
CREATE UNIQUE INDEX calls_engine_call ON calls.calls (engine, engine_call_id) WHERE engine_call_id IS NOT NULL;
CREATE INDEX calls_carrier_call ON calls.calls (carrier, carrier_call_id) WHERE carrier_call_id IS NOT NULL;
CREATE INDEX calls_org_task ON calls.calls (org_id, task_id) WHERE task_id IS NOT NULL;
-- Live calls, oldest first, for the runner's orphan sweep (modules/calls/runner/src/orphans.ts).
CREATE INDEX calls_live_started ON calls.calls (started_at) WHERE ended_at IS NULL;
SELECT voice.track_updated_at('calls.calls');
SELECT voice.track_version('calls.calls');
SELECT voice.org_table('calls.calls');

-- An outbound call names its task's contact (the person the dialer calls), whoever writes the row:
-- call setup sets an inbound call's contact itself, and the dialer (W2-DIAL) may leave it out. Within
-- the calls schema, as the inserting role, so row-level security holds.
CREATE FUNCTION calls.outbound_call_contact() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
  AS $$
BEGIN
  IF NEW.direction = 'outbound' AND NEW.contact_id IS NULL AND NEW.task_id IS NOT NULL THEN
    SELECT t.contact_id INTO NEW.contact_id FROM calls.tasks t WHERE t.org_id = NEW.org_id AND t.id = NEW.task_id;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER outbound_call_contact BEFORE INSERT ON calls.calls
  FOR EACH ROW EXECUTE FUNCTION calls.outbound_call_contact();

CREATE TABLE calls.legs (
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
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT legs_credential_with_version CHECK ((credential_id IS NULL) = (credential_version IS NULL))
);
SELECT voice.org_table('calls.legs');

CREATE TABLE calls.turns (
  org_id text NOT NULL,
  call_id text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 0),
  speaker text NOT NULL CHECK (speaker IN ('caller', 'agent', 'staff')),
  text text NOT NULL,
  at_ms integer NOT NULL CHECK (at_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (call_id, seq),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE
);
SELECT voice.org_table('calls.turns', true);
SELECT voice.platform_may_purge('calls.turns');

CREATE TABLE calls.state (
  call_id text PRIMARY KEY,
  org_id text NOT NULL,
  holder text,
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  lease_until timestamptz,
  state jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE
);
CREATE INDEX state_lease ON calls.state (lease_until) WHERE holder IS NOT NULL;
SELECT voice.track_updated_at('calls.state');
SELECT voice.org_table('calls.state');

CREATE TABLE calls.commands (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  call_id text NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*$'),
  payload jsonb NOT NULL DEFAULT '{}',
  -- The contracts' CallCommandStatus: queued until the runner starts it, running while a transfer
  -- waits for its outcome, then done or failed.
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE
);
CREATE INDEX commands_open ON calls.commands (call_id, created_at) WHERE status IN ('queued', 'running');
SELECT voice.track_updated_at('calls.commands');
SELECT voice.org_table('calls.commands');

-- Call events an engine sent by webhook, for the runner that follows the call: once per provider event
-- ID within the call, in the order received. Call setup writes them; the runner reads them past its
-- cursor (calls.state.state) and deletes them when it finishes the call, so the caller's words they
-- carry stay only in calls.turns, under its retention. seq is numbered per call by the writer, under
-- the call's row lock, so it grows in commit order and the runner's cursor never skips one.
CREATE TABLE calls.engine_events (
  org_id text NOT NULL,
  call_id text NOT NULL,
  event_id text NOT NULL,
  seq bigint NOT NULL CHECK (seq >= 1),
  event jsonb NOT NULL CHECK (jsonb_typeof(event) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (call_id, event_id),
  UNIQUE (call_id, seq),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE
);
SELECT voice.org_table('calls.engine_events');

-- Voicemails, from the agent or from the carrier's safety net when Voice can't answer.
CREATE TABLE calls.voicemails (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  call_id text,
  contact_id text,
  phone_number_id text,
  source text NOT NULL CHECK (source IN ('agent', 'safety_net')),
  from_number text CHECK (from_number ~ '^\+[1-9][0-9]{1,14}$'),
  carrier text,
  carrier_call_id text,
  recording_key text,
  duration_seconds integer CHECK (duration_seconds >= 0),
  transcript text,
  received_at timestamptz NOT NULL,
  -- When a safety-net voicemail became a message (MessageService.recordVoicemail): the row is the
  -- message listed by GET /v1/messages, with the same ID. Null while the import is under way.
  imported_at timestamptz,
  handled_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE SET NULL (call_id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  FOREIGN KEY (org_id, phone_number_id) REFERENCES core.phone_numbers (org_id, id) ON DELETE SET NULL (phone_number_id)
  -- No CHECK that a safety-net voicemail has its carrier call: recordVoicemail without a voicemailId
  -- (the MessageService contract suite, a carrier that gives none) stores one with no carrier. The
  -- import job always sets both, and the unique index below finds its row again by them.
);
-- The safety net's import finds a voicemail again by its carrier call, so it is imported once.
CREATE UNIQUE INDEX voicemails_carrier_call ON calls.voicemails (carrier, carrier_call_id) WHERE carrier_call_id IS NOT NULL;
CREATE INDEX voicemails_org_received ON calls.voicemails (org_id, received_at DESC, id DESC);
-- The nightly purge of recordings past the organization's retention.
CREATE INDEX voicemails_recordings ON calls.voicemails (org_id, received_at) WHERE recording_key IS NOT NULL;
SELECT voice.track_updated_at('calls.voicemails');
SELECT voice.track_version('calls.voicemails');
SELECT voice.org_table('calls.voicemails');

-- A message a caller left for the team: who to call back and why. Shown in the inbox as needing action
-- until handled (handled from the inbox arrives as inbox.conversation.closed.v1 or a direct command).
CREATE TABLE calls.callback_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  call_id text,
  contact_id text,
  from_number text CHECK (from_number ~ '^\+[1-9][0-9]{1,14}$'),
  name text,
  callback_number text CHECK (callback_number ~ '^\+[1-9][0-9]{1,14}$'),
  email text,
  body text NOT NULL,
  urgent boolean NOT NULL DEFAULT false,
  -- What the caller asked for and what was arranged (contracts MessageCallback): a callback task exists
  -- exactly when it is `automatic` or `staff_will_call`.
  callback text NOT NULL DEFAULT 'not_requested' CHECK (
    callback IN ('not_requested', 'automatic', 'staff_will_call', 'not_possible', 'not_arranged')
  ),
  callback_task_id text,
  handled_at timestamptz,
  handled_by text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE SET NULL (call_id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  -- A closed task is purged with the organization's retention, or erased with its contact; the request
  -- (the message) stays and loses its task. So a task means a callback was arranged, but a purged
  -- task leaves an arranged callback with none.
  FOREIGN KEY (org_id, callback_task_id) REFERENCES calls.tasks (org_id, id) ON DELETE SET NULL (callback_task_id),
  CONSTRAINT callback_requests_task CHECK (callback_task_id IS NULL OR callback IN ('automatic', 'staff_will_call'))
);
-- GET /v1/messages: newest first, filtered by status and urgency.
CREATE INDEX callback_requests_org_created ON calls.callback_requests (org_id, created_at DESC, id DESC);
CREATE INDEX callback_requests_open ON calls.callback_requests (org_id, created_at DESC, id DESC) WHERE handled_at IS NULL;
CREATE INDEX callback_requests_call ON calls.callback_requests (org_id, call_id) WHERE call_id IS NOT NULL;
SELECT voice.track_updated_at('calls.callback_requests');
SELECT voice.track_version('calls.callback_requests');
SELECT voice.org_table('calls.callback_requests');

-- Caller verification ------------------------------------------------------------------------------------

CREATE TABLE calls.contact_pins (
  org_id text NOT NULL,
  contact_id text NOT NULL,
  pin_hash text NOT NULL,
  wrong_entries integer NOT NULL DEFAULT 0 CHECK (wrong_entries >= 0),
  locked_at timestamptz,
  set_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, contact_id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE CASCADE
);
SELECT voice.track_updated_at('calls.contact_pins');
SELECT voice.org_table('calls.contact_pins');

CREATE TABLE calls.verifications (
  org_id text NOT NULL,
  call_id text NOT NULL,
  attempts_left integer NOT NULL CHECK (attempts_left >= 0),
  subject_confirmed boolean NOT NULL DEFAULT false,
  proof text,
  pending_method text CHECK (pending_method IN ('pin', 'text_code')),
  pending_contact_id text,
  pending_since timestamptz,
  pending_code_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE,
  CHECK ((pending_method IS NULL) = (pending_contact_id IS NULL)),
  CHECK ((pending_method IS NULL) = (pending_since IS NULL)),
  CHECK ((pending_code_hash IS NOT NULL) = (pending_method IS NOT DISTINCT FROM 'text_code'))
);
SELECT voice.track_updated_at('calls.verifications');
SELECT voice.org_table('calls.verifications');

CREATE TABLE calls.verified_contacts (
  org_id text NOT NULL,
  call_id text NOT NULL,
  contact_id text NOT NULL,
  method text NOT NULL CHECK (method IN ('pin', 'text_code', 'confirm_subject')),
  verified_at timestamptz NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  PRIMARY KEY (org_id, call_id, contact_id, method),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.verifications (org_id, call_id) ON DELETE CASCADE
);
SELECT voice.org_table('calls.verified_contacts');

-- Texted verification codes, for the rate limit. The text itself is sent by the sms module.
CREATE TABLE calls.verification_codes (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL,
  contact_id text NOT NULL,
  call_id text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE
);
CREATE INDEX verification_codes_contact ON calls.verification_codes (org_id, contact_id, sent_at DESC);
SELECT voice.org_table('calls.verification_codes');

-- The summary email sent to staff after a call (sent by the email module).
CREATE TABLE calls.staff_notices (
  org_id text NOT NULL,
  call_id text NOT NULL,
  messages integer NOT NULL DEFAULT 0 CHECK (messages >= 0),
  bookings integer NOT NULL DEFAULT 0 CHECK (bookings >= 0),
  changes integer NOT NULL DEFAULT 0 CHECK (changes >= 0),
  outcome text NOT NULL,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls.calls (org_id, id) ON DELETE CASCADE
);
SELECT voice.track_updated_at('calls.staff_notices');
SELECT voice.org_table('calls.staff_notices');

-- Do-not-call ------------------------------------------------------------------------------------------

CREATE TABLE calls.do_not_call (
  org_id text NOT NULL REFERENCES core.orgs (id),
  e164_hmac bytea NOT NULL CHECK (length(e164_hmac) = 32),
  key_id text NOT NULL,
  -- The consent service's sources (contracts ConsentSource): a call, a text message, the API, an import.
  source_module text NOT NULL CHECK (source_module IN ('calls', 'sms', 'api', 'import')),
  source_id text NOT NULL,
  at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, e164_hmac),
  CHECK (expires_at > at)
);
CREATE INDEX do_not_call_expires ON calls.do_not_call (expires_at);
SELECT voice.org_table('calls.do_not_call');

CREATE TABLE calls.dncl_scrubs (
  org_id text NOT NULL REFERENCES core.orgs (id),
  e164_hmac bytea NOT NULL CHECK (length(e164_hmac) = 32),
  key_id text NOT NULL,
  checked_at timestamptz NOT NULL,
  result boolean NOT NULL,
  PRIMARY KEY (org_id, e164_hmac, checked_at)
);
SELECT voice.org_table('calls.dncl_scrubs');

-- The carrier's safety net (answers when Voice can't): one row per carrier account.
CREATE TABLE calls.safety_net_accounts (
  credential_id text PRIMARY KEY,
  sync_service_sid text,
  service_sid text,
  environment_sid text,
  function_sid text,
  domain_name text,
  url text,
  function_hash text,
  deployed_at timestamptz,
  map_item_hashes jsonb NOT NULL DEFAULT '{}',
  map_checked_at timestamptz,
  map_rewritten_at timestamptz,
  calls_counted_through bigint,
  reported_through bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Twilio requests the trunk's disaster recovery URL; only an https Function URL is ever stored.
  CONSTRAINT safety_net_accounts_https CHECK (url IS NULL OR url ~ '^https://')
);
SELECT voice.track_updated_at('calls.safety_net_accounts');
SELECT voice.platform_table('calls.safety_net_accounts');
