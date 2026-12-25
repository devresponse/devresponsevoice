-- Whether a visitor found an answer helpful (design 21.3; packages/chat QUESTIONS.md Q10).
ALTER TABLE chat_messages ADD COLUMN helpful bool;
CREATE INDEX chat_messages_unhelpful ON chat_messages (org_id, conversation_id) WHERE helpful = false;
