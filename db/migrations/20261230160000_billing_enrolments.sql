-- billing: which business an organization stands for, its free trial, and the emails about both
-- (docs/design/billing-design.md, sections 1, 7 and 9; contracts Q285). Additive.
--
-- Worker role: runner. Links out of this module: org_id into core.orgs.

-- What another product, such as AlloPages, said of an organization: which business it stands for, and
-- when the claim is final. An organization an operator turned on has no row.
CREATE TABLE billing.enrolments (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  -- The product's own organization in AUTH, and the business as the product knows it. A claim that was
  -- lost and won by somebody else gives one business a second organization.
  product_org_id text NOT NULL CHECK (product_org_id <> ''),
  business_ref text NOT NULL CHECK (business_ref <> ''),
  -- The product's own; an older one changes nothing.
  version bigint NOT NULL CHECK (version > 0),
  -- Until then the trial and buying wait; null once the claim is final.
  claim_final_at timestamptz,
  -- The business had its trial in another organization.
  trial_used boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX enrolments_business ON billing.enrolments (product_org_id, business_ref);
SELECT voice.track_updated_at('billing.enrolments');
SELECT voice.org_table('billing.enrolments');

-- Every trial that started. Kept when an organization is purged, as its credits are: it names no person,
-- and a business has one trial however often it comes back.
CREATE TABLE billing.trials (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  product_org_id text,
  business_ref text,
  plan_key text NOT NULL,
  plan_version integer NOT NULL,
  credits_milli bigint NOT NULL CHECK (credits_milli >= 0),
  started_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  -- The kit user who started it, or the operator who gave it.
  started_by text NOT NULL,
  -- Set on a trial an operator gave; the others are the one each business has.
  given_reason text,
  -- When the organization left it: at its end, or sooner for a paid tier.
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (plan_key, plan_version) REFERENCES billing.plan_versions (plan_key, version),
  CHECK (ends_at > started_at),
  CHECK ((product_org_id IS NULL) = (business_ref IS NULL))
);
CREATE UNIQUE INDEX trials_one_per_business ON billing.trials (product_org_id, business_ref)
  WHERE given_reason IS NULL AND business_ref IS NOT NULL;
CREATE UNIQUE INDEX trials_one_per_org ON billing.trials (org_id) WHERE given_reason IS NULL;
CREATE INDEX trials_org ON billing.trials (org_id, started_at DESC);
SELECT voice.track_updated_at('billing.trials');
SELECT voice.org_table('billing.trials');

-- One email to the billing managers, each written once in the transaction of what it is about and sent by
-- a job. The month's two alerts about credits stay in billing.alerts.
CREATE TABLE billing.notices (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL,
  -- What it is about, so it goes once: `trial:<id>:last_day`.
  notice_key text NOT NULL,
  data jsonb NOT NULL,
  emailed_at timestamptz,
  email_outcome text CHECK (email_outcome IN ('sent', 'no_billing_managers')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, notice_key)
);
CREATE INDEX notices_to_send ON billing.notices (created_at) WHERE emailed_at IS NULL;
SELECT voice.track_updated_at('billing.notices');
SELECT voice.org_table('billing.notices');

ALTER TABLE billing.periods
  -- What a trial brought in the month, beside the tier's own credits.
  ADD COLUMN trial_milli bigint NOT NULL DEFAULT 0 CHECK (trial_milli >= 0);
