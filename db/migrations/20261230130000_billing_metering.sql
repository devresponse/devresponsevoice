-- billing: every call, text, reply and email is charged in AI credits (docs/design/billing-design.md,
-- sections 3, 5 and 8). Additive: the columns of the plan allowances, the overage prices and the
-- spending cap stay, unread. Amounts of credits are whole thousandths of a credit.
--
-- Worker role: runner. Links out of this module: org_id into core.orgs.

-- Accounts ------------------------------------------------------------------------------------------

ALTER TABLE billing.accounts
  -- The tier's version the organization is on: set on a trial and on a paid tier, and kept while its
  -- payment is late or its last period runs out. Free is whatever free version is on sale, and a
  -- managed account has the operator's own terms.
  ADD COLUMN plan_key text,
  ADD COLUMN plan_version integer,
  ADD COLUMN trial_ends_at timestamptz,
  -- The end of what the customer has paid for. A month that starts before it brings its credits; one
  -- that starts at or after it waits for the payment.
  ADD COLUMN paid_through timestamptz,
  -- The month whose credits have come: equal to cycle_start once they have.
  ADD COLUMN credited_cycle timestamptz,
  DROP CONSTRAINT accounts_state_check,
  ADD CONSTRAINT accounts_state_check
    CHECK (state IN ('free', 'trial', 'managed', 'active', 'past_due', 'canceled')),
  -- It asked every paid account for allowances per kind of use.
  DROP CONSTRAINT accounts_check4,
  ADD CONSTRAINT accounts_plan_fkey
    FOREIGN KEY (plan_key, plan_version) REFERENCES billing.plan_versions (plan_key, version),
  ADD CONSTRAINT accounts_plan_check CHECK ((plan_key IS NULL) = (plan_version IS NULL)),
  ADD CONSTRAINT accounts_plan_state_check
    CHECK ((state IN ('trial', 'active', 'past_due', 'canceled')) = (plan_key IS NOT NULL)),
  ADD CONSTRAINT accounts_trial_check CHECK ((state = 'trial') = (trial_ends_at IS NOT NULL)),
  ADD CONSTRAINT accounts_paid_through_check
    CHECK (paid_through IS NULL OR state IN ('active', 'past_due', 'canceled'));

-- Months --------------------------------------------------------------------------------------------

ALTER TABLE billing.periods
  -- The month's credits (the tier's, the trial's or the operator's), and what the month used of any lot.
  ADD COLUMN included_milli bigint NOT NULL DEFAULT 0 CHECK (included_milli >= 0),
  ADD COLUMN used_milli bigint NOT NULL DEFAULT 0 CHECK (used_milli >= 0),
  -- What uses cost past the last credit, which nobody pays.
  ADD COLUMN absorbed_milli bigint NOT NULL DEFAULT 0 CHECK (absorbed_milli >= 0),
  -- What outbound calls cost, for outbound's half of the month.
  ADD COLUMN outbound_milli bigint NOT NULL DEFAULT 0 CHECK (outbound_milli >= 0),
  ADD COLUMN sms_in_segments bigint NOT NULL DEFAULT 0 CHECK (sms_in_segments >= 0),
  ADD COLUMN ai_email_replies bigint NOT NULL DEFAULT 0 CHECK (ai_email_replies >= 0),
  ADD COLUMN ai_text_replies bigint NOT NULL DEFAULT 0 CHECK (ai_text_replies >= 0),
  ADD COLUMN emails_received bigint NOT NULL DEFAULT 0 CHECK (emails_received >= 0),
  ADD COLUMN instant_answers bigint NOT NULL DEFAULT 0 CHECK (instant_answers >= 0);

-- Usage ---------------------------------------------------------------------------------------------

ALTER TABLE billing.usage
  -- What the use took from the lots, and what it cost past the last credit. Both are signed on a
  -- correction, as its quantity is.
  ADD COLUMN credits_milli bigint NOT NULL DEFAULT 0,
  ADD COLUMN absorbed_milli bigint NOT NULL DEFAULT 0,
  -- The version of the credit prices; null when the use was free.
  ADD COLUMN rate_version integer CHECK (rate_version > 0),
  -- Why the use cost nothing; null when it was charged.
  ADD COLUMN free_reason text CHECK (
    free_reason IN ('own_account', 'rejected', 'unanswered', 'under_10_seconds', 'verification_code', 'not_priced')
  ),
  -- 1, then one more for each correction: a text the carrier refused, or counted as another length.
  -- A row is never changed; the sum of a source's rows is what it used and cost.
  ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  -- The month that counts it, also after a correction made in a later one.
  ADD COLUMN cycle_start timestamptz,
  DROP CONSTRAINT usage_kind_check,
  ADD CONSTRAINT usage_kind_check CHECK (
    kind IN (
      'voice_in_seconds', 'voice_out_seconds', 'transfers', 'sms_segments', 'sms_in_segments', 'mms', 'emails',
      'emails_received', 'ai_chat_replies', 'ai_email_replies', 'ai_text_replies', 'instant_answers', 'amd'
    )
  ),
  DROP CONSTRAINT usage_quantity_check,
  ADD CONSTRAINT usage_quantity_check CHECK (revision > 1 OR (quantity >= 0 AND credits_milli >= 0 AND absorbed_milli >= 0)),
  DROP CONSTRAINT usage_org_id_source_module_source_id_kind_key,
  ADD CONSTRAINT usage_source_key UNIQUE (org_id, source_module, source_id, kind, revision);

-- An entry outlives the usage it was for, by the days between the two purges.
ALTER TABLE billing.credit_entries
  DROP CONSTRAINT credit_entries_usage_id_fkey,
  ADD CONSTRAINT credit_entries_usage_id_fkey FOREIGN KEY (usage_id) REFERENCES billing.usage (id) ON DELETE SET NULL;

-- Calls and alerts ----------------------------------------------------------------------------------

ALTER TABLE billing.counted_calls
  ADD COLUMN billed_seconds integer NOT NULL DEFAULT 0 CHECK (billed_seconds >= 0),
  ADD COLUMN credits_milli bigint NOT NULL DEFAULT 0 CHECK (credits_milli >= 0),
  ADD COLUMN absorbed_milli bigint NOT NULL DEFAULT 0 CHECK (absorbed_milli >= 0);

ALTER TABLE billing.alerts
  DROP CONSTRAINT alerts_kind_check,
  ADD CONSTRAINT alerts_kind_check CHECK (
    kind IN (
      'credits_80', 'credits_100', 'voice_80', 'voice_100', 'text_segments_80', 'text_segments_100', 'transfers_80',
      'transfers_100', 'cap_reached'
    )
  );
