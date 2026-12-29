-- email: mail in and out (db/README.md, "email"). Worker role: email.
--
-- Bodies, raw messages and attachments live in object storage (R2); the database holds headers,
-- a short snippet, the text used for search, and storage keys. Threads follow Message-ID,
-- In-Reply-To and References, so replies join the thread they answer.
--
-- Links out of this module: org_id into core.orgs; contact_id into core.contacts. Nothing outside
-- email points in here. Other modules write to a contact by mail through the contracts'
-- EmailService, and the inbox asks with inbox.reply.requested.v1.
--
-- Events (email.outbox): email.thread.updated.v1, email.message.received.v1, email.message.queued.v1,
-- email.message.updated.v1 (sent, delivered, bounced, failed), email.message.deleted.v1, and
-- email.reply.failed.v1 (an inbox reply it could not write). Staff notices
-- (a chat hand-off, a voicemail, a billing alert) are not mail with contacts: their modules send them
-- through the Mailer directly and nothing of them is kept here.

SELECT voice.create_module('email');

-- An address the organization receives at or sends from. Mail for it reaches Voice as a webhook to
-- /hooks/email/{route_token}; verified_at says the deployment may send from the address itself
-- (its domain is one the deployment sends from), else mail goes from the deployment's own sender with
-- Reply-To the mailbox. A mailbox with mail is disabled rather than deleted.
CREATE TABLE email.mailboxes (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  address text NOT NULL UNIQUE CHECK (address = lower(address) AND address LIKE '%_@_%'),
  route_token text NOT NULL UNIQUE CHECK (route_token ~ '^[A-Za-z0-9_-]{16,128}$'),
  display_name text,
  receives boolean NOT NULL DEFAULT true,
  sends boolean NOT NULL DEFAULT true,
  verified_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
SELECT voice.track_updated_at('email.mailboxes');
SELECT voice.org_table('email.mailboxes');

-- One conversation by mail with one other party (counterpart, the address the organization writes
-- with). subject_norm is the subject without Re:/Fwd: and in lower case, for threading a mail that
-- names no Message-ID the thread knows.
CREATE TABLE email.threads (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  mailbox_id text NOT NULL,
  counterpart text NOT NULL CHECK (counterpart = lower(counterpart) AND counterpart LIKE '%_@_%'),
  subject text,
  subject_norm text NOT NULL DEFAULT '',
  contact_id text,
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, mailbox_id) REFERENCES email.mailboxes (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id)
);
CREATE INDEX threads_latest ON email.threads (org_id, last_message_at DESC, id DESC);
CREATE INDEX threads_contact ON email.threads (org_id, contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX threads_counterpart ON email.threads (org_id, counterpart);
CREATE INDEX threads_subject ON email.threads (org_id, mailbox_id, counterpart, subject_norm, last_message_at DESC);
SELECT voice.track_updated_at('email.threads');
SELECT voice.track_version('email.threads');
SELECT voice.org_table('email.threads');

CREATE TABLE email.messages (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  thread_id text NOT NULL,
  mailbox_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  message_id_header text NOT NULL,
  in_reply_to text,
  references_headers text[] NOT NULL DEFAULT '{}',
  from_address text NOT NULL,
  from_name text,
  to_addresses text[] NOT NULL DEFAULT '{}',
  cc_addresses text[] NOT NULL DEFAULT '{}',
  reply_to text,
  subject text,
  snippet text,
  search_text text,
  text_key text,
  html_key text,
  raw_key text,
  size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  has_attachments boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('received', 'queued', 'sending', 'sent', 'delivered', 'bounced', 'failed', 'spam')),
  provider text,
  provider_message_id text,
  sent_by_kind text CHECK (sent_by_kind IN ('staff', 'agent', 'system')),
  sent_by_id text,
  source_module text,
  source_id text,
  -- The inbox reply this mail sends (inbox.reply.requested.v1), so it is sent once.
  reply_id text,
  -- Why a mail was not sent or came back: 'suppressed', a vendor failure kind, 'bounce', 'complaint'.
  error text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  status_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, mailbox_id, message_id_header),
  FOREIGN KEY (org_id, thread_id) REFERENCES email.threads (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, mailbox_id) REFERENCES email.mailboxes (org_id, id),
  CONSTRAINT messages_direction_status CHECK ((direction = 'inbound') = (status IN ('received', 'spam'))),
  CONSTRAINT messages_source_pair CHECK ((source_module IS NULL) = (source_id IS NULL))
);
CREATE INDEX messages_thread ON email.messages (org_id, thread_id, occurred_at);
CREATE INDEX messages_in_reply_to ON email.messages (org_id, mailbox_id, in_reply_to) WHERE in_reply_to IS NOT NULL;
CREATE INDEX messages_references ON email.messages USING gin (references_headers);
CREATE UNIQUE INDEX messages_provider ON email.messages (provider, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX messages_pending ON email.messages (status_at) WHERE status IN ('queued', 'sending');
CREATE INDEX messages_provider_id ON email.messages (org_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE UNIQUE INDEX messages_reply ON email.messages (org_id, reply_id) WHERE reply_id IS NOT NULL;
CREATE INDEX messages_occurred ON email.messages (org_id, occurred_at);
SELECT voice.track_updated_at('email.messages');
SELECT voice.track_version('email.messages');
SELECT voice.org_table('email.messages');

CREATE TABLE email.attachments (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  message_id text NOT NULL,
  file_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  content_id text,
  inline boolean NOT NULL DEFAULT false,
  storage_key text NOT NULL,
  sha256 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, message_id) REFERENCES email.messages (org_id, id) ON DELETE CASCADE
);
CREATE INDEX attachments_message ON email.attachments (org_id, message_id);
SELECT voice.org_table('email.attachments');

-- Addresses not to send to again: hard bounces, complaints, unsubscribes.
CREATE TABLE email.suppressions (
  org_id text NOT NULL REFERENCES core.orgs (id),
  address text NOT NULL CHECK (address = lower(address)),
  reason text NOT NULL CHECK (reason IN ('bounce', 'complaint', 'unsubscribe', 'manual')),
  at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, address)
);
SELECT voice.org_table('email.suppressions');
