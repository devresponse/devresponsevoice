-- sms: text messages in and out on the organization's numbers (db/README.md, "sms"). Worker role: sms.
--
-- Links out of this module: org_id into core.orgs; contact_id into core.contacts; phone_number_id
-- into core.phone_numbers. Nothing outside sms points in here. Other modules ask for a text (a
-- verification code, an appointment reminder) with a command event and get sms.message.* back.
--
-- Events (sms.outbox): sms.thread.updated.v1 (contact linked), sms.message.received.v1,
-- sms.message.queued.v1, sms.message.updated.v1 (sent, delivered, failed), sms.message.deleted.v1.

SELECT voice.create_module('sms');

-- One conversation between a business number and one other number.
CREATE TABLE sms.threads (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  phone_number_id text NOT NULL,
  other_e164 text NOT NULL CHECK (other_e164 ~ '^\+[1-9][0-9]{1,14}$'),
  contact_id text,
  last_message_at timestamptz NOT NULL DEFAULT now(),
  opted_out_at timestamptz,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, phone_number_id, other_e164),
  FOREIGN KEY (org_id, phone_number_id) REFERENCES core.phone_numbers (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id)
);
CREATE INDEX threads_latest ON sms.threads (org_id, last_message_at DESC, id DESC);
CREATE INDEX threads_contact ON sms.threads (org_id, contact_id) WHERE contact_id IS NOT NULL;
SELECT voice.track_updated_at('sms.threads');
SELECT voice.track_version('sms.threads');
SELECT voice.org_table('sms.threads');

CREATE TABLE sms.messages (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  thread_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  body text NOT NULL,
  segments integer NOT NULL DEFAULT 1 CHECK (segments >= 0),
  encoding text CHECK (encoding IN ('gsm7', 'ucs2')),
  status text NOT NULL CHECK (status IN ('received', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed')),
  error_code text,
  carrier text NOT NULL,
  carrier_message_id text,
  credential_id text,
  sent_by_kind text CHECK (sent_by_kind IN ('staff', 'agent', 'system')),
  sent_by_id text,
  source_module text,
  source_id text,
  paid_by text CHECK (paid_by IN ('deployment', 'org')),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  status_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, thread_id) REFERENCES sms.threads (org_id, id) ON DELETE CASCADE,
  CONSTRAINT messages_direction_status CHECK ((direction = 'inbound') = (status = 'received')),
  CONSTRAINT messages_source_pair CHECK ((source_module IS NULL) = (source_id IS NULL))
);
CREATE UNIQUE INDEX messages_carrier ON sms.messages (carrier, carrier_message_id) WHERE carrier_message_id IS NOT NULL;
CREATE INDEX messages_thread ON sms.messages (org_id, thread_id, occurred_at);
CREATE INDEX messages_pending ON sms.messages (status_at) WHERE status IN ('queued', 'sending');
SELECT voice.track_updated_at('sms.messages');
SELECT voice.track_version('sms.messages');
SELECT voice.org_table('sms.messages');

-- Pictures and files sent with a text (MMS), kept in object storage.
CREATE TABLE sms.media (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  message_id text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  storage_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, message_id) REFERENCES sms.messages (org_id, id) ON DELETE CASCADE
);
CREATE INDEX media_message ON sms.media (org_id, message_id);
SELECT voice.org_table('sms.media');

-- STOP and START replies, per business number and other number, as the carrier rules require.
CREATE TABLE sms.opt_outs (
  org_id text NOT NULL REFERENCES core.orgs (id),
  phone_number_id text NOT NULL,
  other_e164 text NOT NULL CHECK (other_e164 ~ '^\+[1-9][0-9]{1,14}$'),
  opted_out_at timestamptz NOT NULL,
  keyword text NOT NULL,
  PRIMARY KEY (org_id, phone_number_id, other_e164),
  FOREIGN KEY (org_id, phone_number_id) REFERENCES core.phone_numbers (org_id, id) ON DELETE CASCADE
);
SELECT voice.org_table('sms.opt_outs');
