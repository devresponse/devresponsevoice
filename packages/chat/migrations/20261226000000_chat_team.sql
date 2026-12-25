-- The team in a text chat (design 21.1 level 3, 21.7 step 3): who answers a conversation, who waits for
-- the team, and how to reach a visitor who asked for it. packages/appointments keeps what the visitor
-- left as a `messages` row (contracts QUESTIONS.md Q276).

ALTER TABLE chat_conversations
  ADD COLUMN answering text NOT NULL DEFAULT 'agent' CHECK (answering IN ('agent', 'staff')),
  ADD COLUMN staff_at timestamptz,
  ADD COLUMN waiting_since timestamptz,
  ADD COLUMN visitor_name text,
  ADD COLUMN visitor_phone text,
  ADD COLUMN visitor_email text,
  ADD COLUMN request_count int NOT NULL DEFAULT 0;
CREATE INDEX chat_conversations_waiting ON chat_conversations (org_id, last_message_at DESC, id DESC)
  WHERE waiting_since IS NOT NULL;

ALTER TABLE chat_messages ADD COLUMN author_id text;
