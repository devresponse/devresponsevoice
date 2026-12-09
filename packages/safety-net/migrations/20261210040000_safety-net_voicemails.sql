-- Safety-net voicemails (W1-SAFE; design 8, 9.1, IN-10; packages/db SCHEMA.md `safety_net_voicemails`;
-- docs/briefs/QUESTIONS.md Q26; packages/safety-net QUESTIONS.md Q10).
--
-- One row per voicemail the carrier's safety net recorded, inserted by the import before it fetches
-- the recording. `UNIQUE (carrier, carrier_call_id)` stops a second import; `message_id` is set in the
-- transaction that calls MessageService.recordVoicemail, so a row that has one is done. `recording_key`
-- is set in that same transaction and cleared by the nightly purge once the object is gone from every
-- store. `phone_number_id` and `message_id` carry no foreign key: the number may be released and the
-- message may go with the organization's transcripts, while the row stays the record that this
-- voicemail was imported.

CREATE TABLE safety_net_voicemails (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  phone_number_id text NOT NULL,
  from_number text CHECK (from_number ~ '^\+[1-9][0-9]{1,14}$'),
  carrier text NOT NULL,
  carrier_call_id text NOT NULL,
  recording_key text,
  duration_seconds int CHECK (duration_seconds >= 0),
  received_at timestamptz NOT NULL,
  message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (carrier, carrier_call_id),
  UNIQUE (org_id, id)
);
-- The nightly purge: recordings still stored, oldest first.
CREATE INDEX safety_net_voicemails_recordings ON safety_net_voicemails (org_id, received_at)
  WHERE recording_key IS NOT NULL;
SELECT voice_track_updated_at('safety_net_voicemails');
SELECT voice_org_table('safety_net_voicemails');

-- The list's call items are counted once (the page and the digest line, briefs Q27) and deleted only
-- once the import has checked the call left no recording behind (QUESTIONS.md Q11): the highest list
-- index counted so far.
ALTER TABLE safety_net_accounts ADD COLUMN calls_counted_through bigint;

-- The highest list index already reported to the operator: an item left at Twilio (a number the
-- account doesn't hold, an import that keeps failing) is an error line once, then a warning (Q14).
ALTER TABLE safety_net_accounts ADD COLUMN reported_through bigint;
