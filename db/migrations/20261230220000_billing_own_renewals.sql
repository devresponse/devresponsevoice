-- billing: renewals and sales tax of our own, for a provider that does neither
-- (docs/design/billing-design.md, section 6). Additive: new columns, and a kind of order nothing has
-- written yet.
--
-- Worker role: runner. Each try to renew is an order of its own, because a provider answers the same order
-- with the same charge.

ALTER TABLE billing.orders
  DROP CONSTRAINT orders_kind_check,
  ADD CONSTRAINT orders_kind_check
    CHECK (kind IN ('plan', 'upgrade', 'pack', 'top_up', 'extra_number', 'renewal')),
  -- What a renewal pays for.
  ADD COLUMN period_start timestamptz,
  ADD COLUMN period_end timestamptz,
  ADD CONSTRAINT orders_period_check CHECK (
    (kind = 'renewal') = (period_start IS NOT NULL)
    AND (kind = 'renewal') = (period_end IS NOT NULL)
    AND (kind <> 'renewal' OR (period_end > period_start AND subscription_id IS NOT NULL))
  );

-- One try at a time.
CREATE UNIQUE INDEX orders_one_renewal ON billing.orders (org_id)
  WHERE kind = 'renewal' AND status IN ('open', 'failed');

-- Where the customer is, for the sales tax we add ourselves: ISO 3166-2, such as CA-ON.
ALTER TABLE billing.accounts
  ADD COLUMN tax_region text CHECK (tax_region ~ '^[A-Z]{2}-[A-Z0-9]{1,3}$');
