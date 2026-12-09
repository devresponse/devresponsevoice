-- Facts (design 8 `org_facts`, IN-2; packages/db SCHEMA.md): an organization's weekly hours,
-- closures, services and FAQs, one row each, the fact in `payload` in the shape of its kind
-- (src/facts.ts). The weekly hours are one row per organization (QUESTIONS.md Q2).
--
-- And the questions the agent couldn't answer (10.3 noteUnansweredQuestion), which design 8 gives no
-- table for (QUESTIONS.md Q1): `kb_unanswered_questions`, IDs and the question only.

CREATE TABLE org_facts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  kind text NOT NULL CHECK (kind IN ('hours', 'closure', 'service', 'faq')),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
-- One weekly-hours row per organization.
CREATE UNIQUE INDEX org_facts_one_hours ON org_facts (org_id) WHERE kind = 'hours';
-- Lists read one kind, in the order the organization added them.
CREATE INDEX org_facts_kind_order ON org_facts (org_id, kind, created_at, id);
SELECT voice_track_updated_at('org_facts');
SELECT voice_org_table('org_facts');

CREATE TABLE kb_unanswered_questions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  question text NOT NULL CHECK (length(question) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX kb_unanswered_questions_order ON kb_unanswered_questions (org_id, created_at, id);
SELECT voice_org_table('kb_unanswered_questions');
