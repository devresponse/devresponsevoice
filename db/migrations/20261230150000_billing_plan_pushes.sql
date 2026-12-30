-- billing: the last tier sent to AUTH for each organization (docs/design/billing-design.md, sections 3,
-- 6 and 13; contracts Q284). AUTH keeps the tier as a role and leaves out of everybody's tokens what
-- it lacks. `billing.send_plans` finds the rows to look at again, `billing.send_plan` sends one.
-- Additive.
--
-- Worker role: runner. Links out of this module: org_id into core.orgs.

CREATE TABLE billing.plan_pushes (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  -- Grows with every change; AUTH takes no version older than the one it has. Starts at the
  -- milliseconds since 1970, so it still grows after this database is restored.
  version bigint NOT NULL CHECK (version > 0),
  plan_key text NOT NULL,
  plan_version integer NOT NULL CHECK (plan_version > 0),
  plan_name text NOT NULL,
  features text[] NOT NULL,
  -- When the tier stops by itself; null while it runs on.
  ends_at timestamptz,
  -- When AUTH took this version; null until it has.
  accepted_at timestamptz,
  -- Tries of this version that failed.
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  -- When to look at the organization again, whatever happens before.
  next_at timestamptz NOT NULL,
  -- What was read: the account's updated_at, and the catalog of the release that read it. A change of
  -- either is looked at within a minute.
  account_updated_at timestamptz NOT NULL,
  catalog_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX plan_pushes_next ON billing.plan_pushes (next_at);
SELECT voice.track_updated_at('billing.plan_pushes');
SELECT voice.org_table('billing.plan_pushes');
