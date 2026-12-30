-- billing: what somebody asked for when a subscription is to end at its provider (docs/design/billing-design.md,
-- section 5). Additive: new columns, and one more reason for automatic top-up to go off by itself.
--
-- Worker role: runner. The provider is asked first and answers later, or its message of the end comes before
-- its answer. The reason and the refund are written down before it is asked, so whoever hears of the end
-- first carries them out.

ALTER TABLE billing.subscriptions
  ADD COLUMN end_asked_at timestamptz,
  ADD COLUMN end_asked_reason text CHECK (end_asked_reason IN
    ('canceled', 'unpaid', 'replaced', 'claim_lost', 'deleted', 'disputed', 'operator')),
  -- The unused time is paid back with this reason; null pays nothing back.
  ADD COLUMN end_asked_refund text CHECK (end_asked_refund <> ''),
  -- The operator who asked, if one did.
  ADD COLUMN end_asked_by text,
  ADD CONSTRAINT subscriptions_end_asked_check
    CHECK ((end_asked_at IS NULL) = (end_asked_reason IS NULL)
      AND (end_asked_reason IS NOT NULL OR (end_asked_refund IS NULL AND end_asked_by IS NULL)));

ALTER TABLE billing.auto_top_ups
  DROP CONSTRAINT auto_top_ups_stopped_check,
  ADD CONSTRAINT auto_top_ups_stopped_check CHECK (stopped IN ('card', 'pack', 'refund'));
