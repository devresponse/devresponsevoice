-- When the owners were last emailed that the key was refused, and that their own carrier account's
-- breaker opened, so a key that flaps between valid and invalid, or a breaker that opens again and
-- again, emails them at most once per ORG_CREDENTIALS.RECHECK_INTERVAL_MS, as quota_told_at does for
-- quota (QUESTIONS.md Q2, Q12; integrator's review of PR #28, items 2 and 6).

ALTER TABLE credentials ADD COLUMN invalid_told_at timestamptz;
ALTER TABLE credentials ADD COLUMN carrier_told_at timestamptz;
