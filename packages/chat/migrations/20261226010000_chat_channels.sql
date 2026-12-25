-- Messaging apps as channels of the text chat (design 21.5 `chat_channels`, 21.7 step 4; contracts
-- QUESTIONS.md Q277): an organization's accounts in them, the conversations people have there, and
-- which of our messages the app has delivered.

CREATE TABLE chat_channels (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  widget_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('telegram')),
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
  -- An app sends an account's messages to one place, so it is connected once in all of Voice.
  UNIQUE (kind, account_id),
  FOREIGN KEY (org_id, widget_id) REFERENCES chat_widgets (org_id, id)
);
CREATE INDEX chat_channels_widget ON chat_channels (org_id, widget_id);
SELECT voice_org_table('chat_channels');
SELECT voice_track_updated_at('chat_channels');

ALTER TABLE chat_conversations DROP CONSTRAINT chat_conversations_channel_check;
ALTER TABLE chat_conversations
  ALTER COLUMN session_hash DROP NOT NULL,
  ADD COLUMN channel_id text,
  ADD COLUMN channel_conversation text,
  ADD COLUMN answered_seq int NOT NULL DEFAULT 0,
  ADD CONSTRAINT chat_conversations_channel_check CHECK (channel IN ('web', 'telegram')),
  ADD CONSTRAINT chat_conversations_session_check CHECK ((channel = 'web') = (session_hash IS NOT NULL)),
  ADD CONSTRAINT chat_conversations_channel_fkey
    FOREIGN KEY (org_id, channel_id) REFERENCES chat_channels (org_id, id) ON DELETE SET NULL (channel_id);
CREATE INDEX chat_conversations_channel ON chat_conversations (org_id, channel_id, channel_conversation, created_at DESC)
  WHERE channel_id IS NOT NULL;

ALTER TABLE chat_messages ADD COLUMN delivery text CHECK (delivery IN ('waiting', 'sent', 'failed'));
CREATE INDEX chat_messages_waiting ON chat_messages (org_id, conversation_id, seq) WHERE delivery = 'waiting';
