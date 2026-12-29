-- core: organizations, agents, numbers, staff, contacts and what every channel shares
-- (db/README.md, "core"). The only module other modules may point at with a foreign key.

SELECT voice.create_module('core');

-- Organizations ------------------------------------------------------------------------------------
-- An organization's own settings for one channel live in that channel's module (calls.org_settings,
-- chat.org_settings, ...). The row is created by the operator or the organization sync; the
-- organization's own work may only read it and change its name-independent settings.

CREATE TABLE core.orgs (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  name text NOT NULL,
  timezone text NOT NULL,
  locale text NOT NULL,
  operator_suspended_at timestamptz,
  kit_status text NOT NULL DEFAULT 'active' CHECK (kit_status IN ('active', 'suspended', 'deleted')),
  kit_status_at timestamptz,
  kit_synced_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.track_updated_at('core.orgs');
SELECT voice.track_version('core.orgs');
ALTER TABLE core.orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.orgs FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON core.orgs TO voice_core
  USING (id = voice.current_org()) WITH CHECK (id = voice.current_org());
CREATE POLICY platform_all ON core.orgs TO voice_core_platform USING (true) WITH CHECK (true);
GRANT SELECT ON core.orgs TO voice_core;
GRANT UPDATE (timezone, locale) ON core.orgs TO voice_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON core.orgs TO voice_core_platform;

-- Uploads (greetings and knowledge documents sent through the signed upload API) -------------------
-- One row per upload, from the signed PUT URL to its attachment (modules/core/uploads). Statuses:
-- pending (URL signed), ready (checked and copied to final_key), rejected (refused at /complete),
-- attached (taken by an agent's greeting or a knowledge document; never expires). A kind or a checked
-- type added later extends its CHECK here.

CREATE TABLE core.uploads (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL CHECK (kind IN ('knowledge_document', 'greeting')),
  file_name text NOT NULL CHECK (length(btrim(file_name)) > 0),
  declared_type text NOT NULL,
  declared_size_bytes bigint NOT NULL CHECK (declared_size_bytes > 0),
  checked_type text CHECK (checked_type IN ('pdf', 'docx', 'txt', 'md', 'wav', 'mp3')),
  size_bytes bigint CHECK (size_bytes > 0),
  staging_key text NOT NULL,
  final_key text,
  storage_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'rejected', 'attached')),
  -- While /complete checks the file outside a transaction, its lease: another complete waits for it,
  -- and the cleanup leaves the upload alone until it ends (uploads service.ts).
  checking_until timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  -- The checked type, size and final key are set together, by /complete, on ready and attached uploads only.
  CONSTRAINT uploads_checking_pending CHECK (checking_until IS NULL OR status = 'pending'),
  CONSTRAINT uploads_checked_together CHECK (
    (status IN ('ready', 'attached')) = (checked_type IS NOT NULL)
    AND (checked_type IS NULL) = (size_bytes IS NULL)
    AND (checked_type IS NULL) = (final_key IS NULL)
  )
);
-- The cleanup finds uploads that are not attached and whose 24 hours are up.
CREATE INDEX uploads_expiring ON core.uploads (expires_at) WHERE status <> 'attached';
-- liveKeys reads every live upload of one organization.
CREATE INDEX uploads_org_status ON core.uploads (org_id, status);
SELECT voice.track_updated_at('core.uploads');
SELECT voice.org_table('core.uploads');

-- Agents, trunks, numbers, staff --------------------------------------------------------------------

CREATE TABLE core.agents (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  name text NOT NULL,
  voices jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(voices) = 'object'),
  languages text[] NOT NULL DEFAULT '{}',
  greeting text,
  greeting_upload_id text,
  extra_instructions text,
  transfer_targets jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(transfer_targets) = 'array'),
  deleted_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, greeting_upload_id) REFERENCES core.uploads (org_id, id) ON DELETE SET NULL (greeting_upload_id)
);
SELECT voice.track_updated_at('core.agents');
SELECT voice.track_version('core.agents');
SELECT voice.org_table('core.agents');

-- A carrier trunk. A null org_id is the platform's shared trunk.
CREATE TABLE core.trunks (
  id text PRIMARY KEY,
  org_id text REFERENCES core.orgs (id),
  name text NOT NULL,
  carrier text NOT NULL,
  carrier_trunk_id text NOT NULL,
  origination jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(origination) = 'array'),
  termination_uri text,
  termination_credential_ref text,
  credential_id text NOT NULL,
  disaster_recovery_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (carrier, carrier_trunk_id),
  -- ensureTrunk patches a trunk by the name it was created under, unique within one carrier account.
  UNIQUE (carrier, credential_id, name),
  -- Each trunk has a credential list of its own: rotating a list shared by two trunks would lock one out.
  UNIQUE (carrier, credential_id, termination_credential_ref)
);
SELECT voice.track_updated_at('core.trunks');
SELECT voice.org_table('core.trunks');

-- A business number. capabilities says which channels use it: voice, sms or both.
CREATE TABLE core.phone_numbers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  agent_id text,
  e164 text NOT NULL UNIQUE CHECK (e164 ~ '^\+[1-9][0-9]{1,14}$'),
  capabilities text[] NOT NULL DEFAULT '{voice}' CHECK (capabilities <@ ARRAY['voice', 'sms'] AND cardinality(capabilities) >= 1),
  carrier text NOT NULL,
  carrier_number_id text NOT NULL,
  credential_id text NOT NULL,
  trunk_id text REFERENCES core.trunks (id),
  verified_caller_id_on text[] NOT NULL DEFAULT '{}',
  released_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (carrier, carrier_number_id),
  FOREIGN KEY (org_id, agent_id) REFERENCES core.agents (org_id, id)
);
SELECT voice.track_updated_at('core.phone_numbers');
SELECT voice.track_version('core.phone_numbers');
SELECT voice.org_table('core.phone_numbers');

-- A person on the organization's team who takes appointments or answers conversations.
-- kit_user_id links to the DevResponse Kit user when the person signs in.
CREATE TABLE core.staff (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  name text NOT NULL,
  email text,
  kit_user_id text,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE UNIQUE INDEX staff_org_kit_user ON core.staff (org_id, kit_user_id) WHERE kit_user_id IS NOT NULL;
SELECT voice.track_updated_at('core.staff');
SELECT voice.org_table('core.staff');

-- Contacts ------------------------------------------------------------------------------------------
-- One person or business the organization talks to, on any channel. How to reach them is in
-- contact_identities, so a phone number, an email address and a chat visitor can all be one contact.
-- Two contacts found to be the same person are merged: the loser keeps merged_into_id, and the
-- merge is an event every channel module and the inbox apply.

CREATE TABLE core.contacts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  display_name text,
  timezone text,
  locale text,
  notes text,
  blocked_at timestamptz,
  merged_into_id text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, merged_into_id) REFERENCES core.contacts (org_id, id),
  CONSTRAINT contacts_not_merged_into_self CHECK (merged_into_id IS DISTINCT FROM id)
);
CREATE INDEX contacts_org_name ON core.contacts USING gin (display_name gin_trgm_ops);
CREATE INDEX contacts_org_created ON core.contacts (org_id, created_at DESC);
SELECT voice.track_updated_at('core.contacts');
SELECT voice.track_version('core.contacts');
SELECT voice.org_table('core.contacts');

-- How a contact is reached. value_norm is what makes two identities the same: E.164 for a phone,
-- lower-case for an email, the channel's own ID for a chat visitor or a Telegram user. One identity
-- belongs to one contact per organization.
CREATE TABLE core.contact_identities (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  contact_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('phone', 'email', 'chat_visitor', 'telegram', 'whatsapp')),
  value text NOT NULL,
  value_norm text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  source_module text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, kind, value_norm),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE CASCADE,
  CONSTRAINT contact_identities_phone CHECK (kind <> 'phone' OR value_norm ~ '^\+[1-9][0-9]{1,14}$'),
  CONSTRAINT contact_identities_email CHECK (kind <> 'email' OR (value_norm = lower(btrim(value_norm)) AND value_norm LIKE '%_@_%'))
);
CREATE INDEX contact_identities_contact ON core.contact_identities (org_id, contact_id);
CREATE UNIQUE INDEX contact_identities_one_primary ON core.contact_identities (org_id, contact_id, kind) WHERE is_primary;
SELECT voice.track_updated_at('core.contact_identities');
SELECT voice.org_table('core.contact_identities');

-- Consent to be contacted, per channel and purpose. Append-only: a withdrawal is a new row.
CREATE TABLE core.consents (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  contact_id text,
  address text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('voice', 'sms', 'email')),
  purpose text NOT NULL,
  status text NOT NULL CHECK (status IN ('granted', 'withdrawn')),
  source_module text NOT NULL,
  source_id text NOT NULL,
  wording text NOT NULL CHECK (btrim(wording, E' \t\n\r') <> ''),
  in_writing boolean NOT NULL DEFAULT false,
  at timestamptz NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  CONSTRAINT consents_any_only_withdrawn CHECK (purpose <> 'any' OR status = 'withdrawn')
);
CREATE INDEX consents_address ON core.consents (org_id, channel, address, at DESC);
SELECT voice.org_table('core.consents', true);
SELECT voice.platform_may_purge('core.consents');

-- Audit and deletions --------------------------------------------------------------------------------

CREATE TABLE core.audit_log (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  actor_source text NOT NULL,
  act_as boolean NOT NULL DEFAULT false,
  module text NOT NULL,
  method text NOT NULL CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE')),
  route text NOT NULL,
  target_id text,
  status integer NOT NULL CHECK (status BETWEEN 100 AND 599),
  request_id text
);
CREATE INDEX audit_log_org_at ON core.audit_log (org_id, at DESC);
SELECT voice.org_table('core.audit_log', true);
SELECT voice.platform_may_purge('core.audit_log');

-- The record of a deletion across every module and store. Outlives the organization, so no foreign
-- key. stores lists each module's confirmation as it arrives through events.
CREATE TABLE core.deletions (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  subject text NOT NULL CHECK (subject IN ('org', 'contact', 'conversation', 'knowledge_document')),
  subject_id text NOT NULL,
  actor text NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'verified', 'failed')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  stores jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(stores) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deletions_org_subject CHECK (subject <> 'org' OR subject_id = org_id),
  CONSTRAINT deletions_verified_at CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX deletions_org_requested ON core.deletions (org_id, requested_at DESC);
SELECT voice.track_updated_at('core.deletions');
SELECT voice.org_table('core.deletions');
REVOKE DELETE ON core.deletions FROM voice_core;

-- Every other module may read core (db/README.md, "Rules"); only core writes it.
SELECT voice.core_readable('core.orgs', 'id');
SELECT voice.core_readable(t)
FROM unnest(ARRAY[
  'core.uploads', 'core.agents', 'core.trunks', 'core.phone_numbers', 'core.staff', 'core.contacts',
  'core.contact_identities', 'core.consents', 'core.audit_log', 'core.deletions'
]::regclass[]) AS t;
