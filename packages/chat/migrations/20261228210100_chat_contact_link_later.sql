-- A contact added or corrected after somebody wrote takes the conversations that nobody has yet, by the
-- number or the address the visitor gave. As for calls, and for the same reasons
-- (packages/db, 20261228210000_db_contact_links_later.sql).
--
-- A visitor's number decides before their address, as when they give them: a conversation whose number
-- belongs to a contact is linked to that one already, so it is not free to be taken by address.

CREATE FUNCTION voice_link_contact_chats() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  IF NEW.e164 IS NOT NULL THEN
    UPDATE chat_conversations SET contact_id = NEW.id
    WHERE org_id = NEW.org_id AND contact_id IS NULL AND visitor_phone = NEW.e164;
  END IF;
  IF NEW.email IS NOT NULL THEN
    UPDATE chat_conversations SET contact_id = NEW.id
    WHERE org_id = NEW.org_id AND contact_id IS NULL AND lower(btrim(visitor_email)) = lower(NEW.email);
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER voice_link_contact_chats AFTER INSERT OR UPDATE OF e164, email ON contacts
  FOR EACH ROW EXECUTE FUNCTION voice_link_contact_chats();

CREATE INDEX chat_conversations_unlinked_phone ON chat_conversations (org_id, visitor_phone)
  WHERE contact_id IS NULL AND visitor_phone IS NOT NULL;
CREATE INDEX chat_conversations_unlinked_email ON chat_conversations (org_id, lower(btrim(visitor_email)))
  WHERE contact_id IS NULL AND visitor_email IS NOT NULL;
