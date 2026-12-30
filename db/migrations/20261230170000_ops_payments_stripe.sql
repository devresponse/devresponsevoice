-- Stripe is the live payment provider, with Authorize.net to be coded behind it
-- (docs/design/billing-design.md, section 6). Only an operator switches it: the binding is manual, and
-- it names the provider of new purchases alone. The table forces row-level security on its owner too, so
-- the row is written as the platform role.
SET LOCAL ROLE voice_ops_platform;
INSERT INTO ops.vendor_bindings (dependency, adapter_order, levels, mode, active)
VALUES ('payments', ARRAY['stripe', 'authorizenet'], '{"stripe": "live", "authorizenet": "coded"}', 'manual', 'stripe')
ON CONFLICT (dependency) DO NOTHING;
RESET ROLE;
