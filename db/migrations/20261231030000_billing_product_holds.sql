-- billing: credits another DevResponse product, such as AlloPages, sets aside in a business's account for
-- its own AI work, and what the work took (docs/design/billing-design.md, section 10; QUESTIONS.md Q33).
--
-- The credits themselves are held in billing.credit_holds (`product:<id>`) and charged in billing.usage
-- (kind `product_work`, source `billing`/<id>), as every other use's are.
CREATE TABLE billing.product_holds (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  -- The product's own organization in AUTH: the one its token is for.
  product_org_id text NOT NULL,
  milli bigint NOT NULL CHECK (milli > 0),
  -- What the credits are for, as the business reads it in its credit history.
  purpose text NOT NULL CHECK (length(purpose) BETWEEN 1 AND 200),
  expires_at timestamptz NOT NULL,
  -- What the product asked for at the end, and what the lots could give of it.
  settled_milli bigint CHECK (settled_milli > 0 AND settled_milli <= milli),
  charged_milli bigint CHECK (charged_milli >= 0 AND charged_milli <= settled_milli),
  settled_at timestamptz,
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (settled_at IS NULL OR released_at IS NULL),
  CHECK (num_nonnulls(settled_milli, charged_milli, settled_at) IN (0, 3))
);
CREATE INDEX product_holds_org ON billing.product_holds (org_id, created_at);
SELECT voice.track_updated_at('billing.product_holds');
SELECT voice.org_table('billing.product_holds');

ALTER TABLE billing.usage
  DROP CONSTRAINT usage_kind_check,
  ADD CONSTRAINT usage_kind_check CHECK (
    kind IN (
      'voice_in_seconds', 'voice_out_seconds', 'transfers', 'sms_segments', 'sms_in_segments', 'mms', 'emails',
      'emails_received', 'ai_chat_replies', 'ai_email_replies', 'ai_text_replies', 'instant_answers', 'amd',
      'product_work'
    )
  );
