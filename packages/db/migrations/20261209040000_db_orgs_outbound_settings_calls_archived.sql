-- The organization's outbound settings that /v1/org reads and changes (10.4 "outbound window, caps,
-- voicemail"), and an archived call (10.4 "Calls": archive). Section 8 lists neither; the integrator's
-- reading, contracts QUESTIONS.md Q252. A null setting keeps the design's default (OUTBOUND_CAPS; L-3's
-- window), and a setting can only narrow it: the /v1/org route refuses more, and mayCall applies the
-- smaller anyway (contracts Q119, Q120).

ALTER TABLE orgs ADD COLUMN outbound_window jsonb
  CONSTRAINT orgs_outbound_window_object CHECK (jsonb_typeof(outbound_window) = 'object');
ALTER TABLE orgs ADD COLUMN outbound_calls_at_once int
  CONSTRAINT orgs_outbound_calls_at_once_not_negative CHECK (outbound_calls_at_once >= 0);
ALTER TABLE orgs ADD COLUMN outbound_calls_per_day int
  CONSTRAINT orgs_outbound_calls_per_day_not_negative CHECK (outbound_calls_per_day >= 0);
ALTER TABLE orgs ADD COLUMN outbound_minutes_percent double precision
  CONSTRAINT orgs_outbound_minutes_percent_range CHECK (outbound_minutes_percent BETWEEN 0 AND 100);
ALTER TABLE orgs ADD COLUMN outbound_leave_voicemail boolean NOT NULL DEFAULT true;

-- They are the organization's own settings, like the outbound ones before them.
GRANT UPDATE (
  outbound_window, outbound_calls_at_once, outbound_calls_per_day, outbound_minutes_percent, outbound_leave_voicemail
) ON orgs TO voice_app;

-- Archiving hides a call from the default list and keeps everything else; deleting is separate (12).
ALTER TABLE calls ADD COLUMN archived_at timestamptz;
CREATE INDEX calls_org_archived_started ON calls (org_id, started_at DESC) WHERE archived_at IS NULL;
