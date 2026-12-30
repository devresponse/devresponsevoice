-- billing: what an independent review of the credits found (docs/design/billing-design.md, sections 3 and 5).
--
-- Worker role: runner. Reads across modules, once: ops.credentials, chat.org_settings and
-- chat.platform_settings.

ALTER TABLE billing.usage
  DROP CONSTRAINT usage_free_reason_check,
  ADD CONSTRAINT usage_free_reason_check CHECK (
    free_reason IN (
      'own_account', 'rejected', 'unanswered', 'under_10_seconds', 'verification_code', 'broken_off', 'not_priced'
    )
  );

-- The nightly check and the margins read a span of time over every organization.
CREATE INDEX usage_at ON billing.usage (at);

-- Managed plans agreed before there were credits ---------------------------------------------------------
-- They named minutes, texts and transfers, and nothing else was counted: calls on the organization's own
-- model keys and received texts had no limit, and chat had an allowance of its own. From here on one balance
-- pays for all of it, so each gets a number of credits that covers what it could use before. An operator
-- sees the number and can change it. An account that this version has opened already has credited_cycle.

CREATE TEMPORARY TABLE managed_before (org_id text PRIMARY KEY, chat_replies integer, own_keys boolean) ON COMMIT DROP;
GRANT SELECT, INSERT, UPDATE ON managed_before TO voice_billing_platform, voice_chat_platform, voice_ops_platform;

SET LOCAL ROLE voice_billing_platform;
INSERT INTO managed_before
SELECT org_id, 0, false FROM billing.accounts
 WHERE state = 'managed' AND credited_cycle IS NULL AND managed_allowances ->> 'ai_credits' IS NULL;

SET LOCAL ROLE voice_chat_platform;
UPDATE managed_before m
   SET chat_replies = coalesce(
     (SELECT o.monthly_ai_replies FROM chat.org_settings o WHERE o.org_id = m.org_id),
     (SELECT p.monthly_ai_replies FROM chat.platform_settings p),
     0
   );

SET LOCAL ROLE voice_ops_platform;
UPDATE managed_before m
   SET own_keys = EXISTS (
     SELECT FROM ops.credentials c
      WHERE c.org_id = m.org_id AND c.vendor IN ('openai', 'ultravox', 'elevenlabs')
        AND c.superseded_at IS NULL AND c.removed_at IS NULL
   );

SET LOCAL ROLE voice_billing_platform;
UPDATE billing.accounts a
   SET managed_allowances = a.managed_allowances || jsonb_build_object(
     'ai_credits',
     -- A minute is 10 credits, and 12 for the half of them that outbound calls may use.
     coalesce((a.managed_allowances ->> 'voice_minutes')::bigint, 0) * 11
     -- A text sent is 2, and as many again received, at 1.
     + coalesce((a.managed_allowances ->> 'text_segments')::bigint, 0) * 3
     + coalesce((a.managed_allowances ->> 'transfers')::bigint, 0) * 2
     + m.chat_replies
     -- Two calls at any hour of the month, at 1.5 a minute.
     + CASE WHEN m.own_keys THEN 135000 ELSE 0 END
   )
  FROM managed_before m
 WHERE a.org_id = m.org_id;
RESET ROLE;
