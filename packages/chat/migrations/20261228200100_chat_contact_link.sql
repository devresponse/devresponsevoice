-- A conversation names its contact (Yuri, 28 December 2026, in preparation for a unified inbox; the
-- calls and the unique email address are in packages/db, 20261228200000_db_contact_links.sql).
--
-- The visitor typed the number and the address, and nobody checked them: the link says who this looks
-- like, never that the visitor proved it. So nothing may show a visitor the contact's data because of it.

-- Deleting a contact keeps the conversation, without the link, until its own retention ends it.
ALTER TABLE chat_conversations
  ADD COLUMN contact_id text,
  ADD CONSTRAINT chat_conversations_contact_fkey
    FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id) ON DELETE SET NULL (contact_id);

-- As the platform, because the tables force row-level security on their owner too. The number decides
-- when it and the address belong to two contacts.
SET LOCAL ROLE voice_platform;
UPDATE chat_conversations SET contact_id = contacts.id
FROM contacts
WHERE contacts.org_id = chat_conversations.org_id
  AND contacts.e164 = chat_conversations.visitor_phone;
UPDATE chat_conversations SET contact_id = contacts.id
FROM contacts
WHERE chat_conversations.contact_id IS NULL
  AND contacts.org_id = chat_conversations.org_id
  AND lower(contacts.email) = lower(btrim(chat_conversations.visitor_email));
RESET ROLE;

CREATE INDEX chat_conversations_contact ON chat_conversations (org_id, contact_id, last_message_at DESC)
  WHERE contact_id IS NOT NULL;
