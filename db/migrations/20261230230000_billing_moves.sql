-- billing: moving subscribers from one payment provider to another (docs/design/billing-design.md, section
-- 6, "Switching provider"). Additive.
--
-- Worker role: runner.

-- A provider we are leaving: its subscribers are asked for their card at the one that sells now. Written by
-- an operator; an organization's own work reads it to know whether its plan moves.
CREATE TABLE billing.provider_exits (
  id text PRIMARY KEY,
  provider text NOT NULL CHECK (provider <> ''),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  reason text NOT NULL CHECK (reason <> ''),
  -- The kit users.
  started_by text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_by text,
  ended_at timestamptz,
  CHECK ((ended_by IS NULL) = (ended_at IS NULL))
);
CREATE UNIQUE INDEX provider_exits_open ON billing.provider_exits (provider, mode) WHERE ended_at IS NULL;
SELECT voice.platform_table('billing.provider_exits');
CREATE POLICY read_all ON billing.provider_exits FOR SELECT TO voice_billing USING (true);
GRANT SELECT ON billing.provider_exits TO voice_billing;

-- An order of the kind `move` takes a card for the plan at another provider, and no money.
ALTER TABLE billing.orders
  DROP CONSTRAINT orders_kind_check,
  ADD CONSTRAINT orders_kind_check
    CHECK (kind IN ('plan', 'upgrade', 'pack', 'top_up', 'extra_number', 'renewal', 'move')),
  ADD CONSTRAINT orders_move_check CHECK (kind <> 'move' OR (subscription_id IS NOT NULL AND amount_minor = 0));

-- `moved`: what the plan was at the provider it left, kept as an ended row so that late news of it finds
-- something. An ended row with a `next_look_at` hasn't been ended at its provider yet, which didn't answer.
ALTER TABLE billing.subscriptions
  DROP CONSTRAINT subscriptions_end_reason_check,
  ADD CONSTRAINT subscriptions_end_reason_check CHECK (end_reason IN
    ('canceled', 'unpaid', 'provider', 'replaced', 'claim_lost', 'deleted', 'disputed', 'operator', 'moved'));
CREATE INDEX subscriptions_to_end ON billing.subscriptions (next_look_at)
  WHERE status = 'ended' AND next_look_at IS NOT NULL;
