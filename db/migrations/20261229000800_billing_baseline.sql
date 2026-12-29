-- billing: plans, allowances, usage and limits (db/README.md, "billing"). Worker role: runner.
--
-- Usage arrives as events from calls, sms, email and chat and is recorded once per source record
-- (usage.source_module, usage.source_id, usage.kind). Live call limits are checked synchronously
-- through billing's interface, never by reading another module's tables.
--
-- Links out of this module: org_id into core.orgs.
--
-- Events (billing.outbox): billing.limits.changed.v1, billing.alert.raised.v1.

SELECT voice.create_module('billing');

CREATE TABLE billing.accounts (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  -- Opened lazily as `free` the first time the limits read it, or `managed` by the operator
  -- (contracts BillingAccountState).
  state text NOT NULL CHECK (state IN ('free', 'managed', 'active', 'past_due', 'canceled')),
  provider text,
  provider_customer_id text,
  provider_subscription_id text,
  price_id text,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  cycle_start timestamptz NOT NULL,
  cycle_end timestamptz NOT NULL,
  -- Cycles end on whole months from this instant, on its day of the month or the month's last.
  cycle_anchor timestamptz NOT NULL,
  cap_minor bigint CHECK (cap_minor >= 0),
  -- { voice_minutes, text_segments, transfers, phone_numbers }
  managed_allowances jsonb CHECK (jsonb_typeof(managed_allowances) = 'object'),
  plan_allowances jsonb CHECK (jsonb_typeof(plan_allowances) = 'object'),
  -- { per_minute, per_text_segment, per_transfer }, minor units of `currency`
  overage_prices jsonb CHECK (jsonb_typeof(overage_prices) = 'object'),
  call_limit_seconds integer CHECK (call_limit_seconds > 0),
  -- The plan's or the operator's outbound; `paused` is a state's effect, never stored.
  outbound text NOT NULL DEFAULT 'off' CHECK (outbound IN ('off', 'callbacks_and_reminders', 'all')),
  overage_allowed boolean NOT NULL DEFAULT false,
  past_due_since timestamptz,
  paid_until timestamptz,
  -- The aggregate version of billing.limits.changed.v1: each event takes the next one under the row's
  -- lock, so a later commit always carries a higher version (limits service.ts, limitsChanged).
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cycle_start < cycle_end),
  CHECK (state = 'canceled' OR paid_until IS NULL),
  CHECK (state = 'past_due' OR past_due_since IS NULL),
  CHECK ((state = 'managed') = (managed_allowances IS NOT NULL)),
  CHECK (state IN ('free', 'managed') OR plan_allowances IS NOT NULL)
);
CREATE INDEX accounts_cycle_end ON billing.accounts (cycle_end);
SELECT voice.track_updated_at('billing.accounts');
SELECT voice.org_table('billing.accounts');

CREATE TABLE billing.periods (
  org_id text NOT NULL REFERENCES core.orgs (id),
  cycle_start timestamptz NOT NULL,
  cycle_end timestamptz NOT NULL,
  included_seconds bigint NOT NULL DEFAULT 0 CHECK (included_seconds >= 0),
  used_seconds bigint NOT NULL DEFAULT 0 CHECK (used_seconds >= 0),
  overage_seconds bigint NOT NULL DEFAULT 0 CHECK (overage_seconds >= 0),
  outbound_seconds bigint NOT NULL DEFAULT 0 CHECK (outbound_seconds >= 0),
  own_key_seconds bigint NOT NULL DEFAULT 0 CHECK (own_key_seconds >= 0),
  sms_segments bigint NOT NULL DEFAULT 0 CHECK (sms_segments >= 0),
  own_key_sms_segments bigint NOT NULL DEFAULT 0 CHECK (own_key_sms_segments >= 0),
  emails bigint NOT NULL DEFAULT 0 CHECK (emails >= 0),
  ai_chat_replies bigint NOT NULL DEFAULT 0 CHECK (ai_chat_replies >= 0),
  transfers bigint NOT NULL DEFAULT 0 CHECK (transfers >= 0),
  reserved_seconds bigint NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0),
  overage_minor bigint NOT NULL DEFAULT 0 CHECK (overage_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  inbound_blocked boolean NOT NULL DEFAULT false,
  outbound_blocked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, cycle_start),
  CHECK (cycle_start < cycle_end)
);
SELECT voice.track_updated_at('billing.periods');
SELECT voice.org_table('billing.periods');

-- Every billable unit, once per source record and kind. Kept seven years; the source may be deleted
-- long before, so the reference is plain.
CREATE TABLE billing.usage (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL CHECK (kind IN ('voice_in_seconds', 'voice_out_seconds', 'transfers', 'sms_segments', 'mms', 'emails', 'ai_chat_replies', 'amd')),
  quantity bigint NOT NULL CHECK (quantity >= 0),
  source_module text NOT NULL,
  source_id text NOT NULL,
  vendor text NOT NULL,
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_module, source_id, kind)
);
CREATE INDEX usage_org_at ON billing.usage (org_id, at);
SELECT voice.org_table('billing.usage', true);
SELECT voice.platform_may_purge('billing.usage');

-- Calls in progress: seconds reserved against the allowance while the call runs.
CREATE TABLE billing.live_calls (
  org_id text NOT NULL REFERENCES core.orgs (id),
  call_id text NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  reserved_seconds integer NOT NULL DEFAULT 0 CHECK (reserved_seconds >= 0),
  -- The cycle whose periods row counts the reservation (periods.reserved_seconds), so the call's count
  -- takes it off that cycle, even after a rollover.
  reserved_cycle_start timestamptz,
  connected_seconds integer NOT NULL DEFAULT 0 CHECK (connected_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  CHECK ((reserved_seconds > 0) = (reserved_cycle_start IS NOT NULL))
);
SELECT voice.track_updated_at('billing.live_calls');
SELECT voice.org_table('billing.live_calls');

CREATE TABLE billing.counted_calls (
  org_id text NOT NULL REFERENCES core.orgs (id),
  call_id text NOT NULL,
  cycle_start timestamptz NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  allowance_seconds integer NOT NULL DEFAULT 0 CHECK (allowance_seconds >= 0),
  overage_seconds integer NOT NULL DEFAULT 0 CHECK (overage_seconds >= 0),
  own_key_seconds integer NOT NULL DEFAULT 0 CHECK (own_key_seconds >= 0),
  transfers integer NOT NULL DEFAULT 0 CHECK (transfers >= 0),
  free text CHECK (free IN ('rejected', 'unanswered', 'under_10_seconds')),
  counted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id),
  FOREIGN KEY (org_id, cycle_start) REFERENCES billing.periods (org_id, cycle_start)
);
SELECT voice.org_table('billing.counted_calls');

-- Each text's last settled segment count (contracts BillingLimits.countTextSegments): a later count for
-- the same carrier message moves the cycle's counter by the difference. A table of its own rather than
-- billing.usage, whose rows are written once and carry the vendor, which a text's status doesn't give.
CREATE TABLE billing.text_counts (
  org_id text NOT NULL REFERENCES core.orgs (id),
  carrier_message_id text NOT NULL CHECK (length(carrier_message_id) BETWEEN 1 AND 200),
  segments integer NOT NULL CHECK (segments >= 0),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  -- The cycle that counts the text's segments: a later count moves that cycle's counter, never the
  -- one current by then.
  cycle_start timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, carrier_message_id),
  FOREIGN KEY (org_id, cycle_start) REFERENCES billing.periods (org_id, cycle_start)
);
SELECT voice.track_updated_at('billing.text_counts');
SELECT voice.org_table('billing.text_counts');

-- The allowance and cap alerts of each cycle, each at most once per cycle, and the outbox the billing
-- managers' emails are sent from (limits.email_alert).
CREATE TABLE billing.alerts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  cycle_start timestamptz NOT NULL,
  kind text NOT NULL CHECK (
    kind IN (
      'voice_80', 'voice_100', 'text_segments_80', 'text_segments_100', 'transfers_80', 'transfers_100',
      'cap_reached'
    )
  ),
  data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
  emailed_at timestamptz,
  email_outcome text CHECK (email_outcome IN ('sent', 'no_billing_managers')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, cycle_start, kind),
  FOREIGN KEY (org_id, cycle_start) REFERENCES billing.periods (org_id, cycle_start)
);
CREATE INDEX alerts_unsent ON billing.alerts (created_at) WHERE emailed_at IS NULL;
SELECT voice.org_table('billing.alerts');
