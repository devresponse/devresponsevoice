-- billing: money that goes back, and payments a cardholder disputes (docs/design/billing-design.md,
-- section 5). Additive: one check allows more values, and new columns are empty.
--
-- Worker role: runner. Refunds and disputes are kept seven years with the invoices they are about, also
-- once the organization is deleted.

-- Written before the provider hears of it, so a lost answer never pays back twice.
CREATE TABLE billing.refunds (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  invoice_id text NOT NULL REFERENCES billing.invoices (id),
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- The provider's own ID; null until it has answered.
  provider_refund_id text CHECK (provider_refund_id <> ''),
  -- `provider`: made at the provider by hand, not by us.
  kind text NOT NULL CHECK (kind IN ('unused_credits', 'unused_time', 'amount', 'order', 'provider')),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Before tax.
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  -- With the tax that went back; null until the provider has answered.
  total_minor bigint CHECK (total_minor > 0),
  status text NOT NULL CHECK (status IN ('waiting', 'paid', 'failed')),
  -- What the credit note says.
  reason text NOT NULL,
  -- The operator's kit user; null when a rule or the provider made it.
  requested_by text,
  -- When to ask the provider about it.
  next_look_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, mode, provider_refund_id),
  CHECK ((status = 'waiting') = (next_look_at IS NOT NULL))
);
CREATE INDEX refunds_invoice ON billing.refunds (invoice_id);
CREATE INDEX refunds_look ON billing.refunds (next_look_at) WHERE next_look_at IS NOT NULL;
SELECT voice.track_updated_at('billing.refunds');
SELECT voice.org_table('billing.refunds');

-- A payment its cardholder disputes at the bank. Its unused credits are frozen until the bank decides.
CREATE TABLE billing.disputes (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  invoice_id text NOT NULL REFERENCES billing.invoices (id),
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  provider_dispute_id text NOT NULL CHECK (provider_dispute_id <> ''),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- With tax.
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  status text NOT NULL CHECK (status IN ('open', 'won', 'lost')),
  opened_at timestamptz NOT NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, mode, provider_dispute_id),
  CHECK ((status = 'open') = (decided_at IS NULL))
);
CREATE INDEX disputes_invoice ON billing.disputes (invoice_id);
CREATE INDEX disputes_open ON billing.disputes (org_id) WHERE status = 'open';
SELECT voice.track_updated_at('billing.disputes');
SELECT voice.org_table('billing.disputes');

REVOKE DELETE ON billing.refunds, billing.disputes FROM voice_billing;

-- What an operator did about an order in review. A resolved order is `canceled` and is never carried out.
ALTER TABLE billing.orders
  ADD COLUMN resolution text CHECK (resolution IN ('refunded', 'closed')),
  ADD COLUMN resolved_by text,
  ADD COLUMN resolved_note text;

ALTER TABLE billing.subscriptions
  DROP CONSTRAINT subscriptions_end_reason_check,
  ADD CONSTRAINT subscriptions_end_reason_check CHECK (end_reason IN
    ('canceled', 'unpaid', 'provider', 'replaced', 'claim_lost', 'deleted', 'disputed', 'operator'));

-- The product said that the business left this organization for good: its claim was lost, or it is gone.
ALTER TABLE billing.enrolments ADD COLUMN ended_at timestamptz;
CREATE INDEX enrolments_ended ON billing.enrolments (org_id) WHERE ended_at IS NOT NULL;
