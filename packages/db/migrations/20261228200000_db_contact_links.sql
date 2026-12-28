-- A call names its contact, and an organization has an email address once (Yuri, 28 December 2026, in
-- preparation for a unified inbox). Until now a call met its contact only by comparing numbers.
--
-- The link comes from the caller ID, which can be forged: it says whose conversation this looks like,
-- never that the caller proved who they are (that is `call_verified_contacts`).

-- Duplicates are for the organization to sort out, so they stop the migration; none is deleted. The
-- tables force row-level security on their owner too, so reading rows takes the platform's role.
SET LOCAL ROLE voice_platform;
DO $$
DECLARE
  doubled int;
BEGIN
  SELECT count(*) INTO doubled FROM (
    SELECT 1 FROM contacts WHERE email IS NOT NULL GROUP BY org_id, lower(email) HAVING count(*) > 1
  ) AS d;
  IF doubled > 0 THEN
    RAISE EXCEPTION '% email addresses belong to more than one contact of the same organization', doubled
      USING HINT = 'List them: SELECT org_id, array_agg(id) FROM contacts WHERE email IS NOT NULL GROUP BY org_id, lower(email) HAVING count(*) > 1';
  END IF;
END
$$;
RESET ROLE;
CREATE UNIQUE INDEX contacts_org_email ON contacts (org_id, lower(email)) WHERE email IS NOT NULL;

-- Deleting a contact keeps its calls, without the link.
ALTER TABLE calls
  ADD COLUMN contact_id text,
  ADD CONSTRAINT calls_contact_fkey
    FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id) ON DELETE SET NULL (contact_id);

SET LOCAL ROLE voice_platform;
UPDATE calls SET contact_id = contacts.id
FROM contacts
WHERE contacts.org_id = calls.org_id
  AND contacts.e164 = CASE calls.direction WHEN 'inbound' THEN calls.from_number ELSE calls.to_number END;
RESET ROLE;

CREATE INDEX calls_org_contact ON calls (org_id, contact_id, started_at DESC) WHERE contact_id IS NOT NULL;
