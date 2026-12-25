-- Messages left in a text chat (W1-APPT, added by the integrator; design 21.1 level 3; contracts
-- MessageService.recordChatMessage, QUESTIONS.md Q276). Such a message names its conversation and goes
-- with it, so erasing a conversation erases what the visitor left. No number in it was verified.

ALTER TABLE messages
  ADD COLUMN chat_conversation_id text,
  ADD COLUMN email text,
  DROP CONSTRAINT messages_source_check;
ALTER TABLE messages
  ADD CONSTRAINT messages_source_check CHECK (source IN ('call', 'voicemail', 'chat')),
  ADD CONSTRAINT messages_chat_conversation CHECK ((source = 'chat') = (chat_conversation_id IS NOT NULL)),
  ADD FOREIGN KEY (org_id, chat_conversation_id) REFERENCES chat_conversations (org_id, id) ON DELETE CASCADE;
CREATE INDEX messages_chat ON messages (org_id, chat_conversation_id) WHERE chat_conversation_id IS NOT NULL;
