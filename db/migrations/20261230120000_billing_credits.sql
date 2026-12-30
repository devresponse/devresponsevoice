-- billing: the catalog and the AI credits (docs/design/billing-design.md, sections 2, 3 and 8).
-- Worker role: runner. Amounts of credits are whole thousandths of a credit ("milli"); money is whole
-- cents with a currency.
--
-- Links out of this module: org_id into core.orgs.
--
-- Events (billing.outbox): billing.credits.granted.v1, billing.credits.exhausted.v1.

-- The catalog, copied from modules/billing/service/catalog.json by `billing.apply_catalog`. Every
-- organization reads it; only the platform role writes it, and it may change nothing but `on_sale` on
-- a version once written, because a sold version keeps its terms (BL-5).
CREATE TABLE billing.plans (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9-]*$'),
  name text NOT NULL,
  -- Set by an operator for one organization, never bought on the page (Enterprise).
  agreed boolean NOT NULL,
  position integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE billing.plan_versions (
  plan_key text NOT NULL REFERENCES billing.plans (key),
  version integer NOT NULL CHECK (version > 0),
  -- Null on an agreed tier, whose credits and limits are on each account.
  credits_milli bigint CHECK (credits_milli >= 0),
  features text[] NOT NULL,
  -- { agents, knowledge_mb, phone_numbers, directory_posts }
  limits jsonb CHECK (jsonb_typeof(limits) = 'object'),
  call_limit_seconds integer NOT NULL CHECK (call_limit_seconds > 0),
  on_sale boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_key, version)
);
CREATE UNIQUE INDEX plan_versions_on_sale ON billing.plan_versions (plan_key) WHERE on_sale;

CREATE TABLE billing.prices (
  -- key@version, such as starter-month-cad@1.
  id text PRIMARY KEY,
  key text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  -- The tier it buys; null for one more phone number.
  plan_key text,
  plan_version integer,
  period text NOT NULL CHECK (period IN ('month', 'year')),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  on_sale boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key, version),
  CHECK (id = key || '@' || version),
  CHECK ((plan_key IS NULL) = (plan_version IS NULL)),
  FOREIGN KEY (plan_key, plan_version) REFERENCES billing.plan_versions (plan_key, version)
);

CREATE TABLE billing.packs (
  id text PRIMARY KEY,
  key text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  credits_milli bigint NOT NULL CHECK (credits_milli > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  on_sale boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (key, version),
  CHECK (id = key || '@' || version)
);

-- What each event costs: `milli` thousandths of a credit for every `per` units, by version. The
-- newest version applies; a use keeps the version it was charged at (usage.rate_version).
CREATE TABLE billing.rates (
  version integer NOT NULL CHECK (version > 0),
  event text NOT NULL,
  milli bigint NOT NULL CHECK (milli >= 0),
  per integer NOT NULL CHECK (per > 0),
  valid_from timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version, event)
);

CREATE TABLE billing.catalog_runs (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('plan', 'apply', 'verify')),
  -- sha256 of the catalog the run read.
  file_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  -- What the run found or changed.
  result jsonb CHECK (jsonb_typeof(result) = 'object'),
  -- The operator who asked; null for the job.
  requested_by text,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX catalog_runs_started ON billing.catalog_runs (started_at DESC);
SELECT voice.platform_table('billing.catalog_runs');

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['billing.plans', 'billing.plan_versions', 'billing.prices', 'billing.packs', 'billing.rates']
  LOOP
    PERFORM voice.platform_table(t::regclass, true);
    EXECUTE format('CREATE POLICY catalog_read ON %s FOR SELECT TO voice_billing USING (true)', t);
    EXECUTE format('GRANT SELECT ON %s TO voice_billing', t);
  END LOOP;
END
$$;
GRANT UPDATE (name, position) ON billing.plans TO voice_billing_platform;
GRANT UPDATE (on_sale) ON billing.plan_versions, billing.prices, billing.packs TO voice_billing_platform;

-- Credits granted together, with one end. The lot that ends first is used first; one that never ends,
-- last. `remaining` is the sum of the lot's entries: it changes only with one, under the lock on the
-- organization's billing.accounts row.
CREATE TABLE billing.credit_lots (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL CHECK (kind IN ('trial', 'promo', 'plan', 'pack', 'gift')),
  granted bigint NOT NULL CHECK (granted > 0),
  remaining bigint NOT NULL,
  starts_at timestamptz NOT NULL,
  -- Null: never, while the account is open (packs, and a gift with no end).
  expires_at timestamptz,
  -- A disputed payment's unused credits: kept, and not usable while set.
  frozen_at timestamptz,
  -- What the grant answers: a cycle, an order, a code's use or an operator's request. A repeated
  -- message or a retried job finds its lot here and grants nothing.
  source_key text NOT NULL CHECK (length(source_key) BETWEEN 1 AND 200),
  -- An operator's reason.
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (org_id, source_key),
  CHECK (remaining BETWEEN 0 AND granted),
  CHECK (expires_at IS NULL OR expires_at > starts_at)
);
CREATE INDEX credit_lots_usable ON billing.credit_lots (org_id, expires_at) WHERE remaining > 0;
CREATE INDEX credit_lots_ending ON billing.credit_lots (expires_at) WHERE remaining > 0 AND expires_at IS NOT NULL;
SELECT voice.track_updated_at('billing.credit_lots');
SELECT voice.org_table('billing.credit_lots');

-- One change to one lot: plus adds, minus uses. Never edited; a correction is a new row. Kept seven
-- years, like billing.usage, also once the organization is deleted.
CREATE TABLE billing.credit_entries (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  lot_id text NOT NULL,
  amount bigint NOT NULL CHECK (amount <> 0),
  reason text NOT NULL CHECK (reason IN ('grant', 'use', 'return', 'expire', 'refund', 'correct')),
  usage_id bigint REFERENCES billing.usage (id),
  rate_version integer,
  -- What the entry answers, such as usage:<id>. The same thing written again changes nothing.
  entry_key text NOT NULL CHECK (length(entry_key) BETWEEN 1 AND 200),
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, entry_key, lot_id),
  FOREIGN KEY (org_id, lot_id) REFERENCES billing.credit_lots (org_id, id)
);
CREATE INDEX credit_entries_lot ON billing.credit_entries (lot_id);
CREATE INDEX credit_entries_org_at ON billing.credit_entries (org_id, at);
CREATE INDEX credit_entries_usage ON billing.credit_entries (usage_id) WHERE usage_id IS NOT NULL;
SELECT voice.org_table('billing.credit_entries', true);
SELECT voice.platform_may_purge('billing.credit_entries');

-- Credits set aside for something running: a call, a text or a reply on its way. A hold lapses at
-- `expires_at`, so a process that died gives its credits back.
CREATE TABLE billing.credit_holds (
  org_id text NOT NULL REFERENCES core.orgs (id),
  -- What holds them, such as call:<id>.
  hold_key text NOT NULL CHECK (length(hold_key) BETWEEN 1 AND 200),
  milli bigint NOT NULL CHECK (milli > 0),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, hold_key)
);
CREATE INDEX credit_holds_expired ON billing.credit_holds (expires_at);
SELECT voice.track_updated_at('billing.credit_holds');
SELECT voice.org_table('billing.credit_holds');
