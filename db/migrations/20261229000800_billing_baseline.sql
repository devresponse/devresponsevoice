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
  state text NOT NULL CHECK (state IN ('trial', 'active', 'past_due', 'cancelled', 'managed')),
  provider text,
  provider_customer_id text,
  provider_subscription_id text,
  price_id text,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  cycle_start timestamptz NOT NULL,
  cycle_end timestamptz NOT NULL,
  cycle_anchor timestamptz NOT NULL,
  cap_minor bigint CHECK (cap_minor >= 0),
  managed_allowances jsonb,
  plan_allowances jsonb,
  overage_prices jsonb,
  call_limit_seconds integer CHECK (call_limit_seconds > 0),
  outbound text NOT NULL DEFAULT 'off' CHECK (outbound IN ('off', 'on', 'blocked')),
  overage_allowed boolean NOT NULL DEFAULT false,
  past_due_since timestamptz,
  paid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cycle_start < cycle_end)
);
SELECT voice.track_updated_at('billing.accounts');
SELECT voice.org_table('billing.accounts');

CREATE TABLE billing.periods (
  org_id text NOT NULL REFERENCES core.orgs (id),
  cycle_start timestamptz NOT NULL,
  cycle_end timestamptz NOT NULL,
  included_seconds bigint NOT NULL DEFAULT 0,
  used_seconds bigint NOT NULL DEFAULT 0,
  overage_seconds bigint NOT NULL DEFAULT 0,
  outbound_seconds bigint NOT NULL DEFAULT 0,
  own_key_seconds bigint NOT NULL DEFAULT 0,
  sms_segments bigint NOT NULL DEFAULT 0,
  own_key_sms_segments bigint NOT NULL DEFAULT 0,
  emails bigint NOT NULL DEFAULT 0,
  ai_chat_replies bigint NOT NULL DEFAULT 0,
  transfers bigint NOT NULL DEFAULT 0,
  reserved_seconds bigint NOT NULL DEFAULT 0,
  overage_minor bigint NOT NULL DEFAULT 0,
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
  connected_seconds integer NOT NULL DEFAULT 0 CHECK (connected_seconds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id)
);
SELECT voice.track_updated_at('billing.live_calls');
SELECT voice.org_table('billing.live_calls');

CREATE TABLE billing.counted_calls (
  org_id text NOT NULL REFERENCES core.orgs (id),
  call_id text NOT NULL,
  cycle_start timestamptz NOT NULL,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  paid_by text NOT NULL CHECK (paid_by IN ('deployment', 'org')),
  allowance_seconds integer NOT NULL DEFAULT 0,
  overage_seconds integer NOT NULL DEFAULT 0,
  own_key_seconds integer NOT NULL DEFAULT 0,
  transfers integer NOT NULL DEFAULT 0,
  free text,
  counted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, call_id)
);
SELECT voice.org_table('billing.counted_calls');

CREATE TABLE billing.alerts (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  cycle_start timestamptz NOT NULL,
  kind text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}',
  emailed_at timestamptz,
  email_outcome text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, cycle_start, kind)
);
SELECT voice.org_table('billing.alerts');
