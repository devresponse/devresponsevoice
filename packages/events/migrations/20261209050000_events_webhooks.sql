-- W1-EVT's tables (design 8, 10.5; packages/db SCHEMA.md `webhook_endpoints`, `webhook_deliveries`).
-- Both are organization tables whose org_id may be null: such rows are the operator's own endpoints and
-- their deliveries, which only voice_platform sees (voice_org_table). Two columns beyond SCHEMA.md,
-- `secret_last4` and `retry_until`, are recorded in packages/events/QUESTIONS.md (Q4, Q6).

CREATE TABLE webhook_endpoints (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs (id),
  url text NOT NULL CHECK (url ~ '^https://' AND char_length(url) <= 2000),
  -- The signing secret as an envelope (QUESTIONS.md Q3): its data key wrapped by the KeyWrapper.
  secret_ciphertext bytea NOT NULL,
  -- What GET shows of the secret, which is shown whole only once (catalog `secret_last4`).
  secret_last4 text NOT NULL CHECK (char_length(secret_last4) = 4),
  -- Empty: every webhook event of the endpoint's scope.
  event_types text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
CREATE INDEX webhook_endpoints_org ON webhook_endpoints (org_id, id);
SELECT voice_track_updated_at('webhook_endpoints');
SELECT voice_org_table('webhook_endpoints');

CREATE TABLE webhook_deliveries (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs (id),
  endpoint_id text NOT NULL REFERENCES webhook_endpoints (id) ON DELETE CASCADE,
  -- The events row (webhook-id); no foreign key, because events are purged after 24 hours.
  event_id bigint NOT NULL,
  -- The envelope as sent: the delivery's own copy (10.5).
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  -- When retrying stops: 72 hours after the delivery was queued, or after a replay.
  retry_until timestamptz NOT NULL,
  last_status integer,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- A delivery never points into another organization's endpoint.
  FOREIGN KEY (org_id, endpoint_id) REFERENCES webhook_endpoints (org_id, id) ON DELETE CASCADE,
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_log ON webhook_deliveries (endpoint_id, id);
CREATE INDEX webhook_deliveries_final ON webhook_deliveries (updated_at) WHERE status <> 'pending';
SELECT voice_track_updated_at('webhook_deliveries');
SELECT voice_org_table('webhook_deliveries');
