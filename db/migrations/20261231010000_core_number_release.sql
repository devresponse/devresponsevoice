-- Phone numbers a plan has no room for any more (docs/design/billing-design.md, section 3, "After a
-- downgrade"): they keep working for a while, then they are released after two warnings.
ALTER TABLE core.phone_numbers
  -- When it is released; null while the plan has room for it.
  ADD COLUMN release_at timestamptz,
  -- How many of the two emails about it were sent.
  ADD COLUMN release_warnings smallint NOT NULL DEFAULT 0 CHECK (release_warnings BETWEEN 0 AND 2),
  ADD CONSTRAINT phone_numbers_release_check CHECK (release_at IS NOT NULL OR release_warnings = 0);
