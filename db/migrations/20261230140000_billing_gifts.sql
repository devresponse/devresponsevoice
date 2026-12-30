-- billing: credits an operator gives an organization (docs/design/billing-design.md, section 11,
-- question 11). One given alone is usable at once; a large one waits for a second operator. The credits
-- themselves are a lot of kind `gift` whose source_key is `gift:<id>`. Additive.
--
-- Worker role: none; the API writes it. Links out of this module: org_id into core.orgs.

CREATE TABLE billing.credit_gifts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  -- Thousandths of a credit.
  milli bigint NOT NULL CHECK (milli > 0),
  -- The organization reads it in its credits' history.
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  -- Null: unused ones never end.
  ends_at timestamptz,
  status text NOT NULL CHECK (status IN ('given', 'waiting', 'declined')),
  -- Kit user IDs. decided_by is the second operator, and null when none was needed.
  requested_by text NOT NULL,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CHECK ((status = 'waiting') = (decided_at IS NULL)),
  CHECK (status <> 'waiting' OR decided_by IS NULL),
  -- Whoever asked can't approve; they may take their own request back.
  CHECK (status = 'declined' OR decided_by IS DISTINCT FROM requested_by)
);
CREATE INDEX credit_gifts_newest ON billing.credit_gifts (created_at DESC, id DESC);
CREATE INDEX credit_gifts_org ON billing.credit_gifts (org_id, created_at DESC);
SELECT voice.track_updated_at('billing.credit_gifts');
SELECT voice.org_table('billing.credit_gifts');
