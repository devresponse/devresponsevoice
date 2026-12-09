-- Managed plans and limits (design 14.4, 14.5, 14.7; packages/db SCHEMA.md `billing_accounts` and
-- `billing_periods`; contracts src/domains/billing-limits.ts). W1-LIM's tables:
--
-- - billing_accounts: one row per organization, opened lazily as `free` the first time the limits
--   read it (contracts Q253), or by PUT /v1/ops/billing/accounts/{org}/managed.
-- - billing_periods: one row per allowance cycle with its counters (14.4). Ended cycles are kept, as
--   they were, for `billing.closeCycle` to rate (14.8; contracts Q236).
-- - billing_live_calls: each call in progress, with its outbound reservation and its latest reading
--   (14.5 "Dialer", "During a call"). Deleted when the call is counted.
-- - billing_counted_calls: what countCall counted for each call, so a second count answers the first.
-- - billing_text_counts: each text's last settled count, so a correction moves the counter by the
--   difference (14.4 "Text segments").
-- - billing_alerts: the allowance and cap alerts of each cycle (14.5), each at most once per cycle,
--   and the outbox the billing managers' emails are sent from (billing-limits.email_alert).
--
-- Columns beyond SCHEMA.md, and the spec columns read in a way of our own, are in
-- packages/billing-limits/QUESTIONS.md (Q1 to Q4).

CREATE TABLE billing_accounts (
  org_id text PRIMARY KEY REFERENCES orgs (id),
  state text NOT NULL CHECK (state IN ('free', 'managed', 'active', 'past_due', 'canceled')),
  provider text,
  provider_customer_id text,
  provider_subscription_id text,
  price_id text,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  cycle_start timestamptz NOT NULL,
  cycle_end timestamptz NOT NULL,
  -- Cycles end on whole months from this instant, on its day of the month or the month's last (BL-6).
  cycle_anchor timestamptz NOT NULL,
  cap_minor bigint CHECK (cap_minor >= 0),
  -- A managed account's allowances: { voice_minutes, text_segments, transfers, phone_numbers }.
  managed_allowances jsonb CHECK (jsonb_typeof(managed_allowances) = 'object'),
  -- A paid plan's allowances, in the same shape, until W4-CAT's catalog answers them from price_id (Q2).
  plan_allowances jsonb CHECK (jsonb_typeof(plan_allowances) = 'object'),
  -- Unit prices past the allowance in `currency`: { per_minute, per_text_segment, per_transfer } (Q2).
  overage_prices jsonb CHECK (jsonb_typeof(overage_prices) = 'object'),
  -- The longest one call may last: the operator's on a managed account, the plan's on a paid one;
  -- null for PLAN_CALL_LIMIT_SECONDS (contracts Q196; QUESTIONS.md Q2).
  call_limit_seconds int CHECK (call_limit_seconds > 0),
  -- The plan's or the operator's outbound (14.3 "Outbound"); `paused` is a state's effect, never stored.
  outbound text NOT NULL DEFAULT 'off' CHECK (outbound IN ('off', 'callbacks_and_reminders', 'all')),
  -- A managed account's calls may go past its allowance (contracts Q128).
  overage_allowed bool NOT NULL DEFAULT false,
  -- `past_due`: when the payment failed; its 7 days of grace run from then (14.5).
  past_due_since timestamptz,
  paid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cycle_end > cycle_start),
  CHECK (state = 'canceled' OR paid_until IS NULL),
  CHECK (state = 'past_due' OR past_due_since IS NULL),
  CHECK ((state = 'managed') = (managed_allowances IS NOT NULL)),
  CHECK (state IN ('free', 'managed') OR plan_allowances IS NOT NULL)
);

CREATE INDEX billing_accounts_cycle_end ON billing_accounts (cycle_end);

SELECT voice_track_updated_at('billing_accounts');
SELECT voice_org_table('billing_accounts');

CREATE TABLE billing_periods (
  org_id text NOT NULL REFERENCES orgs (id),
  cycle_start timestamptz NOT NULL,
  cycle_end timestamptz NOT NULL,
  -- The included seconds of the allowances that applied at the last count (Q3); answers compute it afresh.
  included_seconds bigint NOT NULL CHECK (included_seconds >= 0),
  -- Seconds counted against the allowance, inbound and outbound together (14.4).
  used_seconds bigint NOT NULL DEFAULT 0 CHECK (used_seconds >= 0),
  -- Seconds past the allowance, rated per cycle (14.4 "Overage minutes").
  overage_seconds bigint NOT NULL DEFAULT 0 CHECK (overage_seconds >= 0),
  -- Every counted outbound second, whoever paid: what outbound's 50% share is measured by (contracts Q118).
  outbound_seconds bigint NOT NULL DEFAULT 0 CHECK (outbound_seconds >= 0),
  own_key_seconds bigint NOT NULL DEFAULT 0 CHECK (own_key_seconds >= 0),
  segments bigint NOT NULL DEFAULT 0 CHECK (segments >= 0),
  own_key_segments bigint NOT NULL DEFAULT 0 CHECK (own_key_segments >= 0),
  transfers bigint NOT NULL DEFAULT 0 CHECK (transfers >= 0),
  -- The outbound reservations held in this cycle and not yet settled (14.5).
  reserved_seconds bigint NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0),
  -- The cycle's overage priced as the spending cap counts it (BL-8; contracts Q130), in `currency`.
  overage_minor bigint NOT NULL DEFAULT 0 CHECK (overage_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Not set in wave 1 (Q3).
  inbound_blocked bool NOT NULL DEFAULT false,
  outbound_blocked bool NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, cycle_start),
  CHECK (cycle_end > cycle_start)
);

SELECT voice_track_updated_at('billing_periods');
SELECT voice_org_table('billing_periods');

-- No foreign key to calls: the dialer reserves before it writes the call row (9.2), and a deleted
-- call's usage is still counted (8 `calls`).
CREATE TABLE billing_live_calls (
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  reserved_seconds int NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0),
  connected_seconds int NOT NULL DEFAULT 0 CHECK (connected_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id)
);

SELECT voice_track_updated_at('billing_live_calls');
SELECT voice_org_table('billing_live_calls');

CREATE TABLE billing_counted_calls (
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  cycle_start timestamptz NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  allowance_seconds int NOT NULL CHECK (allowance_seconds >= 0),
  overage_seconds int NOT NULL CHECK (overage_seconds >= 0),
  own_key_seconds int NOT NULL CHECK (own_key_seconds >= 0),
  transfers int NOT NULL CHECK (transfers >= 0),
  free text CHECK (free IN ('rejected', 'unanswered', 'under_10_seconds')),
  counted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  FOREIGN KEY (org_id, cycle_start) REFERENCES billing_periods (org_id, cycle_start)
);

SELECT voice_org_table('billing_counted_calls');

CREATE TABLE billing_text_counts (
  org_id text NOT NULL REFERENCES orgs (id),
  carrier_message_id text NOT NULL CHECK (length(carrier_message_id) BETWEEN 1 AND 200),
  segments int NOT NULL CHECK (segments >= 0),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, carrier_message_id)
);

SELECT voice_track_updated_at('billing_text_counts');
SELECT voice_org_table('billing_text_counts');

CREATE TABLE billing_alerts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  cycle_start timestamptz NOT NULL,
  kind text NOT NULL CHECK (
    kind IN (
      'voice_80', 'voice_100', 'text_segments_80', 'text_segments_100', 'transfers_80', 'transfers_100',
      'cap_reached'
    )
  ),
  -- The event's payload, as emitted (contracts Q35): what the email says.
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  -- When the email job finished with it: sent, or nobody to send to (the operator was alerted).
  emailed_at timestamptz,
  email_outcome text CHECK (email_outcome IN ('sent', 'no_billing_managers')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, cycle_start, kind),
  FOREIGN KEY (org_id, cycle_start) REFERENCES billing_periods (org_id, cycle_start)
);

CREATE INDEX billing_alerts_unsent ON billing_alerts (created_at) WHERE emailed_at IS NULL;

SELECT voice_org_table('billing_alerts');
