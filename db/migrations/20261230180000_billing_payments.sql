-- billing: buying a tier or credits, and what follows a purchase (docs/design/billing-design.md,
-- sections 5, 6, 8 and 9). Additive.
--
-- Worker role: runner. Links out of this module: org_id into core.orgs. Money is whole cents with a
-- currency, before sales tax unless a column says otherwise. No card data is ever here.
--
-- Purchases, subscriptions and receipts are kept seven years, like billing.usage, also once the
-- organization is deleted: the application changes their state and never deletes them.

-- The organization as a payment provider knows it. `mode` keeps a trial run with a provider's test keys
-- apart from real money.
CREATE TABLE billing.provider_customers (
  org_id text NOT NULL REFERENCES core.orgs (id),
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  customer_id text NOT NULL CHECK (customer_id <> ''),
  -- Visits to the provider's page for cards in the hour that started at pages_from.
  pages_from timestamptz,
  pages integer NOT NULL DEFAULT 0 CHECK (pages >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, provider, mode)
);
SELECT voice.track_updated_at('billing.provider_customers');
SELECT voice.org_table('billing.provider_customers');

-- One subscription at one provider: what the organization pays each month or year.
CREATE TABLE billing.subscriptions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- The provider's own ID; null at a provider that can't renew, where our job charges each period.
  provider_subscription_id text CHECK (provider_subscription_id <> ''),
  -- `late`: its last renewal isn't paid.
  status text NOT NULL CHECK (status IN ('active', 'late', 'ended')),
  price_id text NOT NULL REFERENCES billing.prices (id),
  extra_numbers integer NOT NULL DEFAULT 0 CHECK (extra_numbers >= 0),
  -- The paid period.
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  -- What renews when it isn't the same again.
  next_price_id text REFERENCES billing.prices (id),
  next_extra_numbers integer CHECK (next_extra_numbers >= 0),
  -- The owner canceled: it ends with the paid period.
  cancel_at_end boolean NOT NULL DEFAULT false,
  -- Charges nothing while set.
  paused_at timestamptz,
  late_since timestamptz,
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('canceled', 'unpaid', 'provider', 'replaced', 'claim_lost', 'deleted')),
  -- The provider holds a copy of what renews: `terms_sent` is the version it has.
  terms_version integer NOT NULL DEFAULT 1,
  terms_sent integer NOT NULL DEFAULT 0,
  -- When to ask the provider about it, whether or not a message came.
  next_look_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  UNIQUE (provider, mode, provider_subscription_id),
  CHECK (period_end > period_start),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  CHECK ((status = 'late') <= (late_since IS NOT NULL))
);
CREATE UNIQUE INDEX subscriptions_one_live ON billing.subscriptions (org_id) WHERE status <> 'ended';
CREATE INDEX subscriptions_look ON billing.subscriptions (next_look_at) WHERE status <> 'ended';
CREATE INDEX subscriptions_unsent ON billing.subscriptions (id) WHERE status <> 'ended' AND terms_sent < terms_version;
SELECT voice.track_updated_at('billing.subscriptions');
SELECT voice.org_table('billing.subscriptions');

-- What somebody asked to buy, from the click to the payment.
CREATE TABLE billing.orders (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  kind text NOT NULL CHECK (kind IN ('plan', 'upgrade', 'pack', 'top_up', 'extra_number')),
  -- billing.prices or billing.packs, by kind.
  item_id text NOT NULL CHECK (item_id <> ''),
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  -- What the payment must be: after any promo code.
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  -- A change of a subscription: which one, the price it was made against, and the price that follows
  -- at the renewal when that is another one.
  subscription_id text,
  from_price_id text REFERENCES billing.prices (id),
  then_price_id text REFERENCES billing.prices (id),
  status text NOT NULL CHECK (status IN ('open', 'review', 'paid', 'failed', 'expired', 'canceled')),
  -- Why it is in review, failed or was canceled.
  reason text,
  -- The kit user who asked; null when nobody did, as for an automatic top-up.
  requested_by text,
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- The provider's page, or its charge when there was no page.
  checkout_id text,
  charge_id text,
  page_url text,
  return_url text,
  -- When the page stops taking the payment.
  expires_at timestamptz,
  -- When to ask the provider about it, whether or not a message came.
  next_look_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, subscription_id) REFERENCES billing.subscriptions (org_id, id),
  CHECK ((status = 'paid') = (completed_at IS NOT NULL))
);
CREATE INDEX orders_org ON billing.orders (org_id, created_at DESC);
CREATE INDEX orders_person ON billing.orders (requested_by, created_at DESC) WHERE requested_by IS NOT NULL;
CREATE INDEX orders_look ON billing.orders (next_look_at) WHERE next_look_at IS NOT NULL;
CREATE INDEX orders_review ON billing.orders (created_at) WHERE status = 'review';
SELECT voice.track_updated_at('billing.orders');
SELECT voice.org_table('billing.orders');

-- A copy of each charge at a provider: the first payment, every renewal, and a pack.
CREATE TABLE billing.invoices (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  charge_id text NOT NULL CHECK (charge_id <> ''),
  -- What refunds and disputes name.
  payment_id text,
  order_id text REFERENCES billing.orders (id),
  subscription_id text,
  kind text NOT NULL CHECK (kind IN ('plan', 'upgrade', 'pack', 'top_up', 'extra_number', 'renewal')),
  description text NOT NULL,
  -- The receipt's number and pages, once the provider has them.
  number text,
  receipt_url text,
  pay_url text,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
  -- With the tax that went back.
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  status text NOT NULL CHECK (status IN ('open', 'paid', 'void')),
  -- What a subscription's charge pays for.
  period_start timestamptz,
  period_end timestamptz,
  issued_at timestamptz NOT NULL,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, mode, charge_id),
  FOREIGN KEY (org_id, subscription_id) REFERENCES billing.subscriptions (org_id, id),
  CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CHECK (refunded_minor <= amount_minor + tax_minor)
);
CREATE INDEX invoices_org ON billing.invoices (org_id, issued_at DESC, id DESC);
CREATE INDEX invoices_payment ON billing.invoices (provider, mode, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX invoices_subscription ON billing.invoices (subscription_id, period_start) WHERE subscription_id IS NOT NULL;
SELECT voice.track_updated_at('billing.invoices');
SELECT voice.org_table('billing.invoices');

REVOKE DELETE ON billing.subscriptions, billing.orders, billing.invoices FROM voice_billing;

-- The provider's signed messages, each stored once. Only which record it is about: the job reads that
-- from the provider, so no personal details are here and an old message can't bring back an old state.
CREATE TABLE billing.provider_messages (
  id text PRIMARY KEY,
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  -- The provider's ID of the message, which is the same when it sends it again.
  message_id text NOT NULL CHECK (message_id <> ''),
  type text NOT NULL,
  about_kind text NOT NULL,
  about_id text NOT NULL CHECK (about_id <> ''),
  occurred_at timestamptz NOT NULL,
  -- `ignored`: about nothing we sold.
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'done', 'ignored', 'review')),
  attempts integer NOT NULL DEFAULT 0,
  next_look_at timestamptz,
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, mode, message_id, about_kind, about_id),
  CHECK ((status = 'new') = (done_at IS NULL)),
  CHECK ((status = 'new') = (next_look_at IS NOT NULL))
);
CREATE INDEX provider_messages_look ON billing.provider_messages (next_look_at) WHERE status = 'new';
SELECT voice.track_updated_at('billing.provider_messages');
SELECT voice.platform_table('billing.provider_messages');
