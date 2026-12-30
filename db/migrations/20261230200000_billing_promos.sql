-- billing: promo codes (docs/design/billing-design.md, section 4). Additive: new tables, and new columns
-- that are empty.
--
-- Worker role: runner. A campaign says what its codes give and to whom; a code is what a person types; a
-- redemption is one organization's use of one, with a copy of the terms it was promised. Codes are only in
-- this database, never in the repository or in a log line.

CREATE TABLE billing.promo_campaigns (
  id text PRIMARY KEY,
  -- What the customer sees too, on the page to pay and on the receipt.
  name text NOT NULL CHECK (name <> ''),
  kind text NOT NULL CHECK (kind IN ('discount', 'credits', 'trial', 'plan')),
  -- A discount: a part or an amount off each payment, for so many monthly payments; null for all of them.
  percent_off integer CHECK (percent_off BETWEEN 1 AND 100),
  amount_off_minor bigint CHECK (amount_off_minor > 0),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  payments integer CHECK (payments > 0),
  -- The tiers and periods it goes with; null for each of them.
  plan_keys text[] CHECK (cardinality(plan_keys) > 0),
  periods text[] CHECK (cardinality(periods) > 0 AND periods <@ ARRAY['month', 'year']),
  -- Bonus credits, and how many days they last; or how many days the longer trial has.
  credits_milli bigint CHECK (credits_milli > 0),
  days integer CHECK (days > 0),
  -- A tier at no charge, and for how many months.
  plan_key text REFERENCES billing.plans (key),
  months integer CHECK (months > 0),
  -- Only for an organization that never paid for a tier.
  new_only boolean NOT NULL DEFAULT false,
  -- Null: no limit.
  max_uses integer CHECK (max_uses > 0),
  uses_per_org integer NOT NULL DEFAULT 1 CHECK (uses_per_org > 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  stopped_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (num_nonnulls(percent_off, amount_off_minor) = (kind = 'discount')::integer),
  CHECK ((amount_off_minor IS NULL) = (currency IS NULL)),
  CHECK (kind = 'discount' OR num_nonnulls(payments, plan_keys, periods) = 0),
  CHECK ((kind = 'credits') = (credits_milli IS NOT NULL)),
  CHECK ((kind IN ('credits', 'trial')) = (days IS NOT NULL)),
  CHECK (num_nonnulls(plan_key, months) = 2 * (kind = 'plan')::integer)
);
CREATE INDEX promo_campaigns_newest ON billing.promo_campaigns (created_at DESC, id DESC);
SELECT voice.track_updated_at('billing.promo_campaigns');
SELECT voice.platform_table('billing.promo_campaigns');

CREATE TABLE billing.promo_codes (
  id text PRIMARY KEY,
  campaign_id text NOT NULL REFERENCES billing.promo_campaigns (id),
  -- Capital letters and digits only, as `normalCode` leaves what somebody types.
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{6,32}$'),
  -- The one organization it works for; null for a shared code.
  org_id text REFERENCES core.orgs (id),
  max_uses integer CHECK (max_uses > 0),
  disabled_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promo_codes_campaign ON billing.promo_codes (campaign_id, created_at DESC, id DESC);
SELECT voice.track_updated_at('billing.promo_codes');
SELECT voice.platform_table('billing.promo_codes');

-- Kept seven years with the orders whose amount it explains, also once the organization is deleted.
CREATE TABLE billing.promo_redemptions (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  campaign_id text NOT NULL REFERENCES billing.promo_campaigns (id),
  code_id text NOT NULL REFERENCES billing.promo_codes (id),
  -- `reserved`: held for a purchase that isn't paid yet. It counts as a use until `reserved_until`, while
  -- its order is open.
  status text NOT NULL CHECK (status IN ('reserved', 'used')),
  reserved_until timestamptz NOT NULL,
  used_at timestamptz,
  -- No foreign key: the order names the redemption, and two that refer to each other can't be deleted.
  order_id text,
  redeemed_by text NOT NULL,
  -- The campaign's terms as they were promised.
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('discount', 'credits', 'trial', 'plan')),
  percent_off integer,
  amount_off_minor bigint,
  currency text,
  payments integer,
  plan_keys text[],
  periods text[],
  credits_milli bigint,
  days integer,
  plan_key text,
  months integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CHECK ((status = 'used') = (used_at IS NOT NULL))
);
CREATE INDEX promo_redemptions_campaign ON billing.promo_redemptions (campaign_id, created_at DESC, id DESC);
CREATE INDEX promo_redemptions_org ON billing.promo_redemptions (org_id, campaign_id);
SELECT voice.track_updated_at('billing.promo_redemptions');
SELECT voice.org_table('billing.promo_redemptions');

-- Each time somebody tried a code, so nobody can guess one. A job deletes them after a day.
CREATE TABLE billing.promo_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  tried_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX promo_attempts_org ON billing.promo_attempts (org_id, created_at);
CREATE INDEX promo_attempts_person ON billing.promo_attempts (tried_by, created_at);
CREATE INDEX promo_attempts_old ON billing.promo_attempts (created_at);
SELECT voice.org_table('billing.promo_attempts');

ALTER TABLE billing.orders
  -- The code used for it; the amount is after its discount.
  ADD COLUMN promo_redemption_id text,
  ADD FOREIGN KEY (org_id, promo_redemption_id) REFERENCES billing.promo_redemptions (org_id, id);

ALTER TABLE billing.subscriptions
  -- The discount on its payments, while there is one, and how many more payments it is for; null for all.
  ADD COLUMN promo_redemption_id text,
  ADD COLUMN discount_payments integer CHECK (discount_payments > 0),
  ADD FOREIGN KEY (org_id, promo_redemption_id) REFERENCES billing.promo_redemptions (org_id, id),
  ADD CHECK (promo_redemption_id IS NOT NULL OR discount_payments IS NULL);

ALTER TABLE billing.accounts
  -- The end of a tier that a code gives at no charge. Such an account is `canceled`, paid through this day.
  ADD COLUMN free_until timestamptz;
