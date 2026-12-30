-- calls: a code message may go by email too, as a one-time link (contracts QUESTIONS.md Q280). An email
-- has an address instead of a number; every message has exactly the one its channel needs.
ALTER TABLE calls.code_messages
  DROP CONSTRAINT code_messages_channel_check,
  ADD CONSTRAINT code_messages_channel_check CHECK (channel IN ('text', 'call', 'email')),
  ALTER COLUMN to_e164 DROP NOT NULL,
  ADD COLUMN to_email text CHECK (to_email = lower(to_email) AND to_email LIKE '%_@_%'),
  ADD CONSTRAINT code_messages_recipient CHECK (
    CASE WHEN channel = 'email' THEN to_e164 IS NULL AND to_email IS NOT NULL
         ELSE to_e164 IS NOT NULL AND to_email IS NULL END
  );
CREATE INDEX code_messages_to_email ON calls.code_messages (org_id, to_email, created_at DESC)
  WHERE to_email IS NOT NULL;
