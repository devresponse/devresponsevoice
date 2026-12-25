-- Text chat (W2-CHAT; design 21.5; packages/db SCHEMA.md `chat_*`).
--
-- Every organization table is under forced row-level security. A widget's public key and a visitor's
-- session token are looked up as the platform, to find the organization (21.5). The allowance's tables
-- (`chat_usage`, `chat_org_settings`) are the platform's to write: an organization may only read its own.

CREATE TABLE chat_widgets (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  public_key text NOT NULL UNIQUE,
  agent_id text,
  name text NOT NULL,
  websites text[] NOT NULL DEFAULT '{}',
  color text NOT NULL,
  texts jsonb NOT NULL,
  answer_level text NOT NULL CHECK (answer_level IN ('instant', 'ai')),
  enabled bool NOT NULL DEFAULT true,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, agent_id) REFERENCES agents (org_id, id) ON DELETE SET NULL (agent_id)
);
SELECT voice_org_table('chat_widgets');
SELECT voice_track_updated_at('chat_widgets');

CREATE TABLE chat_conversations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  widget_id text NOT NULL,
  channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web')),
  session_hash bytea NOT NULL UNIQUE,
  session_expires_at timestamptz NOT NULL,
  language text NOT NULL CHECK (language IN ('en', 'fr')),
  page_url text,
  message_count int NOT NULL DEFAULT 0,
  answering_until timestamptz,
  last_message_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, widget_id) REFERENCES chat_widgets (org_id, id)
);
CREATE INDEX chat_conversations_latest ON chat_conversations (org_id, last_message_at DESC, id DESC);
CREATE INDEX chat_conversations_retention ON chat_conversations (last_message_at);
CREATE INDEX chat_conversations_widget ON chat_conversations (org_id, widget_id);
SELECT voice_org_table('chat_conversations');

CREATE TABLE chat_messages (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  conversation_id text NOT NULL,
  seq int NOT NULL,
  sender text NOT NULL CHECK (sender IN ('visitor', 'agent', 'staff')),
  text text NOT NULL,
  client_id text,
  answered_by text CHECK (answered_by IN ('instant', 'ai', 'none')),
  sources jsonb NOT NULL DEFAULT '[]',
  model text,
  paid_by text CHECK (paid_by IN ('deployment', 'org')),
  input_tokens int,
  cached_input_tokens int,
  output_tokens int,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, conversation_id, seq),
  UNIQUE (org_id, conversation_id, client_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES chat_conversations (org_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_messages_unanswered ON chat_messages (org_id, conversation_id) WHERE answered_by = 'none';
SELECT voice_org_table('chat_messages');

CREATE TABLE chat_usage (
  org_id text NOT NULL REFERENCES orgs (id),
  month text NOT NULL,
  ai_replies int NOT NULL CHECK (ai_replies >= 0),
  PRIMARY KEY (org_id, month)
);
SELECT voice_org_table('chat_usage');
REVOKE INSERT, UPDATE, DELETE ON chat_usage FROM voice_app;

CREATE TABLE chat_org_settings (
  org_id text PRIMARY KEY REFERENCES orgs (id),
  monthly_ai_replies int CHECK (monthly_ai_replies >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice_org_table('chat_org_settings');
SELECT voice_track_updated_at('chat_org_settings');
REVOKE INSERT, UPDATE, DELETE ON chat_org_settings FROM voice_app;

CREATE TABLE chat_platform_settings (
  id bool PRIMARY KEY DEFAULT true CHECK (id),
  monthly_ai_replies int NOT NULL CHECK (monthly_ai_replies >= 0),
  daily_ai_replies int NOT NULL CHECK (daily_ai_replies >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice_platform_table('chat_platform_settings');
SELECT voice_track_updated_at('chat_platform_settings');

CREATE TABLE chat_platform_usage (
  day date PRIMARY KEY,
  ai_replies int NOT NULL CHECK (ai_replies >= 0)
);
SELECT voice_platform_table('chat_platform_usage');

-- 300 free AI replies for each organization in a month (21.1; Yuri, 25 December 2026), and at most
-- 2,000 a day for the whole platform (packages/chat QUESTIONS.md Q3).
SET LOCAL ROLE voice_platform;
INSERT INTO chat_platform_settings (monthly_ai_replies, daily_ai_replies) VALUES (300, 2000);
RESET ROLE;
