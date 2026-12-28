-- webhooks: the organization's public event log, its live stream and webhook deliveries
-- (db/README.md, "webhooks"). Worker role: runner.
--
-- Every module's outbox is internal. This module consumes the events meant for customers and writes
-- them once into webhooks.events, which gives each organization one ordered stream (by id) for the
-- live events stream and for webhooks, whatever module the event came from.
--
-- Links out of this module: org_id into core.orgs.

SELECT voice.create_module('webhooks');

CREATE TABLE webhooks.events (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  org_id text REFERENCES core.orgs (id),
  source_event_id uuid NOT NULL UNIQUE,
  type text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at timestamptz NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_org_id ON webhooks.events (org_id, id);
CREATE INDEX events_at ON webhooks.events (at);
SELECT voice.org_table('webhooks.events', true);
SELECT voice.platform_may_purge('webhooks.events');

CREATE TABLE webhooks.endpoints (
  id text PRIMARY KEY,
  org_id text REFERENCES core.orgs (id),
  url text NOT NULL CHECK (url ~ '^https://'),
  secret_ciphertext bytea NOT NULL,
  secret_last4 text NOT NULL,
  event_types text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id)
);
SELECT voice.track_updated_at('webhooks.endpoints');
SELECT voice.org_table('webhooks.endpoints');

CREATE TABLE webhooks.deliveries (
  id text PRIMARY KEY,
  org_id text,
  endpoint_id text NOT NULL REFERENCES webhooks.endpoints (id) ON DELETE CASCADE,
  event_id bigint NOT NULL REFERENCES webhooks.events (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  retry_until timestamptz NOT NULL,
  last_status integer,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id)
);
CREATE INDEX deliveries_due ON webhooks.deliveries (next_attempt_at) WHERE status = 'pending';
SELECT voice.track_updated_at('webhooks.deliveries');
SELECT voice.org_table('webhooks.deliveries');
