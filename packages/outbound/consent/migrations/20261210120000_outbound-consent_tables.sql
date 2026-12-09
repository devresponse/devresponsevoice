-- Consent and do-not-call (W2-CONS; design 8, 11.3, L-1, L-2, L-6; packages/db SCHEMA.md `consents`,
-- `do_not_call`, `dncl_scrubs`; contracts QUESTIONS.md Q125, Q161, Q162, Q233; briefs QUESTIONS.md Q39).
--
-- - consents: every grant and withdrawal, append-only, as the proof (L-1). `seq` is ours
--   (QUESTIONS.md Q1): the order records were appended in, which breaks ties between records given at
--   the same instant. No link to calls or contacts: the proof outlives both.
-- - do_not_call: numbers never to call, by HMAC only, under the key `key_id` names; no link to
--   contacts, so an entry survives a contact's deletion (L-2).
-- - dncl_scrubs: National DNCL checks, by HMAC under the same keys. Written with selling (W5-CAMP).

CREATE TABLE consents (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  e164 text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('voice', 'sms')),
  purpose text NOT NULL,
  status text NOT NULL CHECK (status IN ('granted', 'withdrawn')),
  source_kind text NOT NULL CHECK (source_kind IN ('call', 'message', 'api', 'import')),
  source_ref text NOT NULL,
  wording text NOT NULL CHECK (btrim(wording, E' \t\n\r') <> ''),
  in_writing bool NOT NULL DEFAULT false,
  at timestamptz NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  UNIQUE (org_id, id),
  CHECK (source_kind <> 'call' OR NOT in_writing),
  CHECK (purpose <> 'any' OR status = 'withdrawn')
);
CREATE INDEX consents_number ON consents (org_id, e164, channel, at DESC);
SELECT voice_org_table('consents', true);
SELECT voice_platform_may_purge('consents');

CREATE TABLE do_not_call (
  org_id text NOT NULL REFERENCES orgs (id),
  e164_hmac bytea NOT NULL CHECK (length(e164_hmac) = 32),
  key_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('call', 'message', 'api', 'import')),
  source_ref text NOT NULL,
  at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, e164_hmac),
  CHECK (expires_at > at)
);
CREATE INDEX do_not_call_expires ON do_not_call (expires_at);
SELECT voice_org_table('do_not_call');

CREATE TABLE dncl_scrubs (
  org_id text NOT NULL REFERENCES orgs (id),
  e164_hmac bytea NOT NULL CHECK (length(e164_hmac) = 32),
  key_id text NOT NULL,
  checked_at timestamptz NOT NULL,
  result bool NOT NULL,
  PRIMARY KEY (org_id, e164_hmac, checked_at)
);
SELECT voice_org_table('dncl_scrubs');
