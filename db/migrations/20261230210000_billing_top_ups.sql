-- billing: automatic top-up (docs/design/billing-design.md, sections 4 and 8). Additive: a new table and an
-- index on orders of a kind nothing has written yet.
--
-- Worker role: runner. An organization's owner agrees that their card is charged for a pack whenever the
-- credits left fall below a number, up to an amount a month.

CREATE TABLE billing.auto_top_ups (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  enabled boolean NOT NULL,
  -- The paid plan it goes with, whose card is charged. Another one later needs a new yes.
  subscription_id text NOT NULL,
  pack_id text NOT NULL REFERENCES billing.packs (id),
  below_milli bigint NOT NULL CHECK (below_milli > 0),
  -- The most to charge in one month of the account, before sales tax.
  month_max_minor bigint NOT NULL CHECK (month_max_minor > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Refused charges in a row.
  refused integer NOT NULL DEFAULT 0 CHECK (refused >= 0),
  -- Not before then: after a refusal, or once the month's most is reached.
  next_try_at timestamptz,
  -- Why it went off by itself: the card was refused too often, or the pack isn't sold any more.
  stopped text CHECK (stopped IN ('card', 'pack')),
  -- The kit user who last said how it works.
  changed_by text NOT NULL,
  changed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, subscription_id) REFERENCES billing.subscriptions (org_id, id),
  CHECK (stopped IS NULL OR NOT enabled)
);
CREATE INDEX auto_top_ups_enabled ON billing.auto_top_ups (org_id) WHERE enabled;
SELECT voice.track_updated_at('billing.auto_top_ups');
SELECT voice.org_table('billing.auto_top_ups');

-- One charge at a time.
CREATE UNIQUE INDEX orders_one_top_up ON billing.orders (org_id)
  WHERE kind = 'top_up' AND status IN ('open', 'failed');
