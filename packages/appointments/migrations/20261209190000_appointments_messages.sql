-- Messages (W1-APPT; design 8, 10.3 takeMessage, 10.4 "Messages", IN-3; packages/db SCHEMA.md
-- `messages`; contracts src/domains/messages.ts, QUESTIONS.md Q18 and Q234).
--
-- A message taken on a call, or imported from a safety-net voicemail (IN-10; call_id null). A
-- message stays when its call is deleted, with call_id set to null (SCHEMA.md `calls`). Its body and
-- the caller's name go when the organization's transcripts do (QUESTIONS.md Q12).

CREATE TABLE messages (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text,
  contact_id text,
  from_number text,
  name text,
  callback_number text,
  body text NOT NULL,
  urgent bool NOT NULL DEFAULT false,
  -- What the caller asked for and what was arranged (contracts MessageCallback; Q18).
  callback text NOT NULL CHECK (
    callback IN ('not_requested', 'automatic', 'staff_will_call', 'not_possible', 'not_arranged')
  ),
  callback_task_id text,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE SET NULL (call_id),
  -- A callback task exists exactly when the callback is automatic or staff_will_call (Q18).
  CHECK ((callback_task_id IS NOT NULL) = (callback IN ('automatic', 'staff_will_call')))
);
-- GET /v1/messages: newest first, filtered by status and urgency.
CREATE INDEX messages_org_created ON messages (org_id, created_at DESC, id DESC);
CREATE INDEX messages_org_new ON messages (org_id, created_at DESC, id DESC) WHERE handled_at IS NULL;
CREATE INDEX messages_call ON messages (org_id, call_id) WHERE call_id IS NOT NULL;
SELECT voice_track_updated_at('messages');
SELECT voice_org_table('messages');
