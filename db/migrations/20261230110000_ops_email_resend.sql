-- Resend is the live mailer, with Amazon SES and Postmark coded behind it (design 7.1). A deployment
-- whose email was switched, by an operator or by a breaker, keeps the binding it has: the switch would
-- otherwise be undone without anybody's decision. The table forces row-level security on its owner too,
-- so the row is changed as the platform role.
SET LOCAL ROLE voice_ops_platform;
UPDATE ops.vendor_bindings
SET adapter_order = ARRAY['resend', 'ses', 'postmark'],
  -- Postmark keeps its level: an operator may have made it ready.
  levels = levels || '{"resend": "live", "ses": "coded"}',
  active = 'resend'
WHERE dependency = 'email'
  AND active = 'ses'
  AND adapter_order = ARRAY['ses', 'postmark']
  AND switched_at IS NULL;
RESET ROLE;
