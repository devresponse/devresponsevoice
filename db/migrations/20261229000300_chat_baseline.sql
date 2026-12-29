-- chat: the website chat widget and messaging channels such as Telegram (db/README.md, "chat").
-- Worker role: chat.
--
-- Links out of this module: org_id into core.orgs; contact_id into core.contacts; agent_id into
-- core.agents. Nothing outside chat points in here.
--
-- Events (chat.outbox): chat.conversation.started.v1, chat.conversation.updated.v1 (contact linked,
-- visitor details, staff answering, moved to another widget), chat.chat_message.created.v1,
-- chat.chat_message.updated.v1 (delivery), chat.handoff.requested.v1, chat.handoff.handled.v1,
-- chat.handoff.deleted.v1 (each hand-off deleted with its conversation, emitted before it),
-- chat.conversation.deleted.v1, chat.reply.failed.v1 (an inbox reply the chat can't send). A hand-off also
-- goes out as the public message.created through the event sink, which writes it here as
-- chat.message.created.v1 with aggregate_type 'message'; the chat's own message events are
-- chat.chat_message.*, so the two never share a type.
--
-- Consumes: core.contact.created.v1, core.contact.updated.v1, core.contact.merged.v1 and
-- core.contact.deleted.v1 (consumer chat_contacts), which set, move or clear
-- chat.conversations.contact_id from core.contact_identities; its own chat.conversation.started.v1 and
-- .updated.v1 (consumer chat_conversation_links), which recompute that link once the conversation's
-- change committed, so a contact core added meanwhile isn't missed; and inbox.reply.requested.v1 with
-- channel chat (consumer chat_inbox_replies), the team's reply from the unified inbox.
--
-- A hand-off request lives as long as its conversation (ON DELETE CASCADE): erasing a conversation or
-- the 90-day retention takes its hand-offs too. The calls/messages retention may delete one earlier.

SELECT voice.create_module('chat');

CREATE TABLE chat.widgets (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  public_key text NOT NULL UNIQUE,
  agent_id text,
  name text NOT NULL,
  websites text[] NOT NULL DEFAULT '{}',
  color text NOT NULL,
  -- The widget's words per language, in the order the organization gave: the first is the default
  -- language (modules/chat/service widgets.ts).
  texts jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(texts) = 'array'),
  answer_level text NOT NULL CHECK (answer_level IN ('instant', 'ai')),
  enabled boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES core.agents (org_id, id) ON DELETE SET NULL (agent_id)
);
SELECT voice.track_updated_at('chat.widgets');
SELECT voice.org_table('chat.widgets');

-- A messaging account connected to a widget, such as a Telegram bot. Secrets are encrypted.
CREATE TABLE chat.channels (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  widget_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('telegram', 'whatsapp')),
  account_id text NOT NULL,
  name text NOT NULL,
  url text NOT NULL,
  secrets_ciphertext bytea NOT NULL,
  key_last4 text NOT NULL,
  route_token text NOT NULL UNIQUE,
  secret_hash bytea NOT NULL,
  failed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (kind, account_id),
  FOREIGN KEY (org_id, widget_id) REFERENCES chat.widgets (org_id, id)
);
CREATE INDEX channels_widget ON chat.channels (org_id, widget_id);
SELECT voice.track_updated_at('chat.channels');
SELECT voice.org_table('chat.channels');

CREATE TABLE chat.conversations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  widget_id text NOT NULL,
  channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'telegram', 'whatsapp')),
  channel_id text,
  channel_conversation text,
  session_hash bytea UNIQUE,
  session_expires_at timestamptz NOT NULL,
  contact_id text,
  visitor_name text,
  visitor_phone text CHECK (visitor_phone ~ '^\+[1-9][0-9]{1,14}$'),
  visitor_email text,
  language text NOT NULL CHECK (language IN ('en', 'fr')),
  page_url text,
  answering text NOT NULL DEFAULT 'agent' CHECK (answering IN ('agent', 'staff')),
  answering_until timestamptz,
  staff_at timestamptz,
  waiting_since timestamptz,
  message_count integer NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  request_count integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  answered_seq integer NOT NULL DEFAULT 0 CHECK (answered_seq >= 0),
  last_message_at timestamptz NOT NULL DEFAULT now(),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, widget_id) REFERENCES chat.widgets (org_id, id),
  FOREIGN KEY (org_id, channel_id) REFERENCES chat.channels (org_id, id) ON DELETE SET NULL (channel_id),
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  CONSTRAINT conversations_web_has_session CHECK ((channel = 'web') = (session_hash IS NOT NULL))
);
CREATE INDEX conversations_latest ON chat.conversations (org_id, last_message_at DESC, id DESC);
CREATE INDEX conversations_retention ON chat.conversations (last_message_at);
CREATE INDEX conversations_widget ON chat.conversations (org_id, widget_id);
CREATE INDEX conversations_contact ON chat.conversations (org_id, contact_id, last_message_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX conversations_waiting ON chat.conversations (org_id, waiting_since) WHERE waiting_since IS NOT NULL;
-- The list of conversations that wait for the team, latest first (GET /v1/chat/conversations?waiting).
CREATE INDEX conversations_waiting_latest ON chat.conversations (org_id, last_message_at DESC, id DESC)
  WHERE waiting_since IS NOT NULL;
-- A contact's identities find the conversations they name (contacts.ts, the chat_contacts consumer).
CREATE INDEX conversations_visitor_phone ON chat.conversations (org_id, visitor_phone) WHERE visitor_phone IS NOT NULL;
CREATE INDEX conversations_visitor_email ON chat.conversations (org_id, lower(btrim(visitor_email)))
  WHERE visitor_email IS NOT NULL;
CREATE INDEX conversations_app_person ON chat.conversations (org_id, channel, channel_conversation)
  WHERE channel_conversation IS NOT NULL;
CREATE INDEX conversations_channel ON chat.conversations (org_id, channel_id, channel_conversation, created_at DESC)
  WHERE channel_id IS NOT NULL;
SELECT voice.track_updated_at('chat.conversations');
SELECT voice.track_version('chat.conversations');
SELECT voice.org_table('chat.conversations');

CREATE TABLE chat.messages (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  seq integer NOT NULL CHECK (seq >= 0),
  sender text NOT NULL CHECK (sender IN ('visitor', 'agent', 'staff')),
  author_id text,
  text text NOT NULL,
  client_id text,
  answered_by text CHECK (answered_by IN ('instant', 'ai', 'none')),
  sources jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(sources) = 'array'),
  model text,
  paid_by text CHECK (paid_by IN ('deployment', 'org')),
  input_tokens integer CHECK (input_tokens >= 0),
  cached_input_tokens integer CHECK (cached_input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  helpful boolean,
  delivery text CHECK (delivery IN ('waiting', 'sent', 'failed')),
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, conversation_id, seq),
  UNIQUE (org_id, conversation_id, client_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES chat.conversations (org_id, id) ON DELETE CASCADE
);
CREATE INDEX messages_unanswered ON chat.messages (org_id, conversation_id) WHERE answered_by = 'none';
CREATE INDEX messages_waiting ON chat.messages (org_id, conversation_id, seq) WHERE delivery = 'waiting';
CREATE INDEX messages_unhelpful ON chat.messages (org_id, conversation_id) WHERE helpful = false;
SELECT voice.track_version('chat.messages');
SELECT voice.org_table('chat.messages');

-- A visitor asked for a person: name, how to reach them and what about. Needs action in the inbox
-- until handled.
CREATE TABLE chat.handoff_requests (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  contact_id text,
  name text,
  phone text CHECK (phone ~ '^\+[1-9][0-9]{1,14}$'),
  email text,
  body text NOT NULL,
  urgent boolean NOT NULL DEFAULT false,
  handled_at timestamptz,
  handled_by text,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES chat.conversations (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, contact_id) REFERENCES core.contacts (org_id, id) ON DELETE SET NULL (contact_id),
  -- How to reach the visitor: at least one of the two (contracts ChatRequestInput).
  CONSTRAINT handoff_requests_reachable CHECK (phone IS NOT NULL OR email IS NOT NULL)
);
CREATE INDEX handoff_requests_open ON chat.handoff_requests (org_id, created_at DESC) WHERE handled_at IS NULL;
CREATE INDEX handoff_requests_list ON chat.handoff_requests (org_id, created_at DESC, id DESC);
CREATE INDEX handoff_requests_conversation ON chat.handoff_requests (org_id, conversation_id);
SELECT voice.track_updated_at('chat.handoff_requests');
SELECT voice.track_version('chat.handoff_requests');
SELECT voice.org_table('chat.handoff_requests');

-- AI reply limits and counts ----------------------------------------------------------------------------
-- The allowance's tables (chat.usage, chat.org_settings) are the platform's to write: an organization
-- may only read its own.

CREATE TABLE chat.org_settings (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  monthly_ai_replies integer CHECK (monthly_ai_replies >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.track_updated_at('chat.org_settings');
SELECT voice.org_table('chat.org_settings');
REVOKE INSERT, UPDATE, DELETE ON chat.org_settings FROM voice_chat;

CREATE TABLE chat.usage (
  org_id text NOT NULL REFERENCES core.orgs (id),
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
  ai_replies integer NOT NULL DEFAULT 0 CHECK (ai_replies >= 0),
  PRIMARY KEY (org_id, month)
);
SELECT voice.org_table('chat.usage');
REVOKE INSERT, UPDATE, DELETE ON chat.usage FROM voice_chat;

CREATE TABLE chat.platform_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  monthly_ai_replies integer NOT NULL CHECK (monthly_ai_replies >= 0),
  daily_ai_replies integer NOT NULL CHECK (daily_ai_replies >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.track_updated_at('chat.platform_settings');
SELECT voice.platform_table('chat.platform_settings');

CREATE TABLE chat.platform_usage (
  day date PRIMARY KEY,
  ai_replies integer NOT NULL DEFAULT 0 CHECK (ai_replies >= 0)
);
SELECT voice.platform_table('chat.platform_usage');

-- 300 free AI replies for each organization in a month (design 21.1; Yuri, 25 December 2026), and at
-- most 2,000 a day for the whole platform (modules/chat/service QUESTIONS.md Q3). The table forces
-- row-level security on its owner too, so the row is written as the platform role.
SET LOCAL ROLE voice_chat_platform;
INSERT INTO chat.platform_settings (monthly_ai_replies, daily_ai_replies) VALUES (300, 2000);
RESET ROLE;
