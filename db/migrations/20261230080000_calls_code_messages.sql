-- calls: a one-time code sent for a caller outside Voice, by text or by an automated call
-- (contracts QUESTIONS.md Q280; POST /v1/code-messages). The code itself is kept only sealed, and only
-- until the message is over; the rows go after 30 days (calls.code_messages_purge).
CREATE TABLE calls.code_messages (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  -- The sender's own ID: one message per ID, however often it is asked for.
  reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 128),
  channel text NOT NULL CHECK (channel IN ('text', 'call')),
  to_e164 text NOT NULL CHECK (to_e164 ~ '^\+[1-9][0-9]{1,14}$'),
  language text NOT NULL CHECK (language IN ('en', 'fr')),
  -- The words and the code, encrypted for this row (api-kit sealed-secret.ts); null once it is over.
  sealed bytea,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed')),
  reason text,
  reply text CHECK (reply IN ('no', 'stop')),
  replied_at timestamptz,
  expires_at timestamptz NOT NULL,
  sms_message_id text,
  credential_id text,
  carrier_call_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, reference),
  CHECK ((status = 'failed') = (reason IS NOT NULL)),
  CHECK ((reply IS NULL) = (replied_at IS NULL))
);
CREATE INDEX code_messages_updated ON calls.code_messages (org_id, updated_at, id);
CREATE INDEX code_messages_to ON calls.code_messages (org_id, to_e164, created_at DESC);
CREATE INDEX code_messages_sms ON calls.code_messages (org_id, sms_message_id) WHERE sms_message_id IS NOT NULL;
CREATE INDEX code_messages_created ON calls.code_messages (created_at);
SELECT voice.track_updated_at('calls.code_messages');
SELECT voice.org_table('calls.code_messages');
