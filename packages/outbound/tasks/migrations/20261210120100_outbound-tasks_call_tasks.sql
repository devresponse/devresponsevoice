-- Call tasks (W2-TASK; packages/db SCHEMA.md `call_tasks`; contracts `CallTask`): an outbound call to
-- make, with its retries; every outbound call runs for one (L-5). A callback asked for on a call is
-- one, `held` for the staff while it can't run on its own (contracts Q18, Q231).
--
-- Beyond the spec (QUESTIONS.md Q1): `claimed_at`, when the attempt in progress was claimed, from
-- which a retry's 4-hour gap counts, and `agent_call_id`, the call that set `agent_outcome`, whose
-- outcome counts only for that call's attempt.
--
-- `campaign_id` has no foreign key until W5-CAMP creates `campaigns` (contracts Q163). The contact's
-- foreign key has no action on delete: a contact with tasks can't be deleted (briefs Q41).
CREATE TABLE call_tasks (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  contact_id text NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{1,14}$'),
  purpose text NOT NULL,
  goal text NOT NULL,
  subject_ref jsonb,
  campaign_id text,
  not_before timestamptz NOT NULL,
  not_after timestamptz,
  allow_transfer bool NOT NULL DEFAULT false,
  status text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  route_failures int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  last_attempt_at timestamptz,
  last_attempt_outcome text,
  last_reason text,
  last_call_id text,
  agent_outcome text,
  note text,
  outcome text,
  claimed_at timestamptz,
  agent_call_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, contact_id) REFERENCES contacts (org_id, id),
  CHECK (attempts >= 0 AND route_failures >= 0),
  CHECK (status IN ('held', 'scheduled', 'in_progress', 'done', 'expired', 'not_callable', 'cancelled')),
  CHECK ((status = 'scheduled') = (next_attempt_at IS NOT NULL)),
  CHECK (status = 'in_progress' OR (claimed_at IS NULL AND agent_outcome IS NULL AND agent_call_id IS NULL)),
  CHECK (length(btrim(goal)) > 0),
  CHECK (subject_ref IS NULL OR jsonb_typeof(subject_ref) = 'object')
);

CREATE INDEX call_tasks_due ON call_tasks (next_attempt_at) WHERE status = 'scheduled';
CREATE INDEX call_tasks_org_status_created ON call_tasks (org_id, status, created_at DESC);
CREATE INDEX call_tasks_org_created ON call_tasks (org_id, created_at DESC, id DESC);
CREATE INDEX call_tasks_open_phone ON call_tasks (org_id, phone) WHERE status IN ('held', 'scheduled', 'in_progress');

SELECT voice_track_updated_at('call_tasks');
SELECT voice_org_table('call_tasks');
