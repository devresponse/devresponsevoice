-- Caller verification (W1-APPT; design IN-5, OUT-6, 10.3 verifyCaller, 11.3; packages/db SCHEMA.md
-- `contact_pins` and `contact_text_codes`; contracts CallerVerification, QUESTIONS.md Q21, Q131,
-- Q134, Q239).
--
-- - contact_pins: a contact's keypad PIN, as a slow hash only, and its lock, counted over all calls.
--   ON DELETE CASCADE from contacts is ours (QUESTIONS.md Q13).
-- - contact_text_codes: when each code was texted to a contact, for the cap over all calls. No code.
-- - call_verifications and call_verified_contacts: what one call has verified, its attempts left,
--   the check waiting (a texted code only as a hash) and the proof words of confirm_subject. SCHEMA.md
--   has no table for them; they go with their call (QUESTIONS.md Q13).

CREATE TABLE contact_pins (
  contact_id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  pin_hash text NOT NULL,
  wrong_entries int NOT NULL DEFAULT 0 CHECK (wrong_entries >= 0),
  locked_at timestamptz,
  set_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id) ON DELETE CASCADE
);
SELECT voice_track_updated_at('contact_pins');
SELECT voice_org_table('contact_pins');

CREATE TABLE contact_text_codes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  contact_id text NOT NULL,
  call_id text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE
);
CREATE INDEX contact_text_codes_contact ON contact_text_codes (contact_id, sent_at);
SELECT voice_org_table('contact_text_codes', true);
SELECT voice_platform_may_purge('contact_text_codes');

CREATE TABLE call_verifications (
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  attempts_left int NOT NULL CHECK (attempts_left >= 0),
  -- confirm_subject succeeded on this outbound call (OUT-6).
  subject_confirmed bool NOT NULL DEFAULT false,
  -- The person's own words confirm_subject verified with (contracts Q134); gone with the
  -- organization's transcripts (QUESTIONS.md Q14).
  proof text,
  -- The check waiting for its value: `pin` (keypad) or `text_code` (with the code's hash).
  pending_method text CHECK (pending_method IN ('pin', 'text_code')),
  pending_contact_id text,
  pending_since timestamptz,
  pending_code_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CHECK ((pending_method IS NULL) = (pending_contact_id IS NULL)),
  CHECK ((pending_method IS NULL) = (pending_since IS NULL)),
  CHECK ((pending_code_hash IS NOT NULL) = (pending_method IS NOT DISTINCT FROM 'text_code'))
);
SELECT voice_track_updated_at('call_verifications');
SELECT voice_org_table('call_verifications');

CREATE TABLE call_verified_contacts (
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  contact_id text NOT NULL,
  method text NOT NULL CHECK (method IN ('pin', 'text_code', 'confirm_subject')),
  verified_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, call_id, contact_id, method),
  FOREIGN KEY (org_id, call_id) REFERENCES call_verifications (org_id, call_id) ON DELETE CASCADE
);
SELECT voice_org_table('call_verified_contacts');
