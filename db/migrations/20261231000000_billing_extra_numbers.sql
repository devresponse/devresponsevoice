-- Extra phone numbers, bought beside a tier (docs/design/billing-design.md, section 2: CA$3 a month each).

-- How many the organization has now. It goes with the tier in `plan_key`: a payment sets it, and it is 0
-- again where the tier ends.
ALTER TABLE billing.accounts
  ADD COLUMN extra_numbers integer NOT NULL DEFAULT 0 CHECK (extra_numbers >= 0);

-- The price they were sold at, which a later one in the catalog doesn't change.
ALTER TABLE billing.subscriptions
  ADD COLUMN extra_price_id text REFERENCES billing.prices (id),
  ADD CONSTRAINT subscriptions_extra_price_check CHECK (extra_numbers = 0 OR extra_price_id IS NOT NULL);

-- An order for more of them adds `quantity` to its subscription.
ALTER TABLE billing.orders
  ADD CONSTRAINT orders_extra_number_check
    CHECK (kind <> 'extra_number' OR (subscription_id IS NOT NULL AND from_price_id IS NOT NULL));
