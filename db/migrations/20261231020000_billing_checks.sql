-- billing: the nightly check (docs/design/billing-design.md, section 9). Additive: two new tables.
--
-- Worker role: runner. A check compares what must agree: balances with their entries, uses with their
-- charges, payments with the provider's, prices, and the tier AUTH has. What doesn't agree is a finding.
-- It stays open until a later check finds it gone, or an operator accepts it. While a finding about
-- balances or payments is open, nothing is topped up automatically.

CREATE TABLE billing.checks (
  id text PRIMARY KEY,
  -- The kit user who asked for it; null for the nightly one.
  requested_by text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  -- Per check: how much was found, and why one couldn't finish.
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
  CHECK (ended_at >= started_at)
);
CREATE INDEX checks_newest ON billing.checks (started_at DESC, id DESC);
SELECT voice.platform_table('billing.checks');

CREATE TABLE billing.findings (
  id text PRIMARY KEY,
  check_name text NOT NULL CHECK (check_name IN ('balances', 'usage', 'payments', 'catalog', 'plan_roles')),
  kind text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]*$'),
  -- What it is about, by its ID: with the kind, one finding however often it is found.
  subject text NOT NULL CHECK (subject <> ''),
  -- No foreign key: payments and credits are kept after their organization is deleted, and so is this.
  org_id text,
  -- IDs and amounts only.
  detail jsonb NOT NULL CHECK (jsonb_typeof(detail) = 'object'),
  -- When the thing happened, for a check that only looks at the last days; null for one that looks at all.
  about_at timestamptz,
  found_at timestamptz NOT NULL,
  seen_at timestamptz NOT NULL,
  -- A later check looked at it again and it was right.
  gone_at timestamptz,
  accepted_at timestamptz,
  accepted_by text,
  accepted_note text,
  UNIQUE (check_name, kind, subject),
  CHECK (num_nonnulls(accepted_at, accepted_by, accepted_note) IN (0, 3))
);
CREATE INDEX findings_open ON billing.findings (found_at DESC, id DESC)
  WHERE gone_at IS NULL AND accepted_at IS NULL;
SELECT voice.platform_table('billing.findings');
