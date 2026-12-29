-- webhooks: the organization's public event log, its live stream and webhook deliveries
-- (db/README.md, "webhooks"). Worker role: runner.
--
-- Every module's outbox is internal. An event meant for customers (the contracts' catalog) is also
-- written here, in the emitting transaction, by the event sink (modules/webhooks): the module emits
-- into its own outbox and then, nested, into webhooks.events, so the public log commits or rolls back
-- with the change it reports. That gives each organization one ordered stream for the live events
-- stream and for webhooks, whatever module the event came from. Its order is by transaction, then id:
-- a reader takes only rows whose transaction is older than every running one (xid below the
-- snapshot's xmin), so a later-committing lower id is never skipped. When a module moves to a database
-- of its own, it hands this module its events through the relay instead.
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
  at timestamptz NOT NULL DEFAULT now(),
  xid xid8 NOT NULL DEFAULT pg_current_xact_id()
);
CREATE INDEX events_order ON webhooks.events (xid, id);
CREATE INDEX events_org_order ON webhooks.events (org_id, xid, id);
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
  -- The event's id, not a reference: the public log keeps 24 hours and a delivery keeps its own
  -- copy of the envelope for its 72 hours of retries and for a replay within 30 days.
  event_id bigint NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  retry_until timestamptz NOT NULL,
  last_status integer,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (endpoint_id, event_id),
  -- An organization's delivery goes to one of its own endpoints. An operator delivery (org_id null,
  -- contracts Q31) is checked only by the plain foreign key above; the sink queues it only for the
  -- operator's endpoints, whose org_id is null too.
  FOREIGN KEY (org_id, endpoint_id) REFERENCES webhooks.endpoints (org_id, id) ON DELETE CASCADE
);
CREATE INDEX deliveries_due ON webhooks.deliveries (next_attempt_at) WHERE status = 'pending';
SELECT voice.track_updated_at('webhooks.deliveries');
SELECT voice.org_table('webhooks.deliveries');
