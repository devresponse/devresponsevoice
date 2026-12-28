-- A contact added or corrected after somebody called takes the calls that nobody has yet (Yuri,
-- 28 December 2026, in preparation for a unified inbox). In the database, so that it holds for every
-- way a contact is made: the API, a booking during the call, and imports to come. packages/chat does the
-- same for its conversations (20261228210100_chat_contact_link_later.sql).
--
-- Only a call without a contact is linked. One that has a contact keeps it when that contact's number
-- changes: the call was still theirs. It runs as whoever changes the contact, so row-level security
-- holds, and it names the organization too, because voice_platform sees them all.

CREATE FUNCTION voice_link_contact_calls() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  UPDATE calls SET contact_id = NEW.id
  WHERE org_id = NEW.org_id
    AND contact_id IS NULL
    AND (CASE direction WHEN 'inbound' THEN from_number ELSE to_number END) = NEW.e164;
  RETURN NULL;
END
$$;

CREATE TRIGGER voice_link_contact_calls AFTER INSERT OR UPDATE OF e164 ON contacts
  FOR EACH ROW WHEN (NEW.e164 IS NOT NULL) EXECUTE FUNCTION voice_link_contact_calls();

CREATE INDEX calls_org_unlinked_number
  ON calls (org_id, (CASE direction WHEN 'inbound' THEN from_number ELSE to_number END))
  WHERE contact_id IS NULL;
