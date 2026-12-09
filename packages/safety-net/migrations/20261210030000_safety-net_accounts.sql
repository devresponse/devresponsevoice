-- The safety net's Twilio accounts (W1-SAFE; design 9.1, IN-10; docs/briefs/QUESTIONS.md Q24, Q25;
-- packages/safety-net QUESTIONS.md Q6).
--
-- One row per Twilio account that holds Voice's trunks or numbers: the operator's (`env:twilio`) and
-- each organization's own (a `credentials` ID). It records the Functions service, environment and
-- Function deployed there, the hash of the code deployed (deploy again only when it changes), the
-- Sync service holding the map and the list, the hash of each map item last pushed, and when the map
-- was last confirmed (13.4: the map sync's dead man's switch). It spans organizations, so it is a
-- platform table.

CREATE TABLE safety_net_accounts (
  credential_id text PRIMARY KEY,
  sync_service_sid text,
  service_sid text,
  environment_sid text,
  function_sid text,
  -- The environment's domain; the Function's URL is https://<domain_name>/safety-net.
  domain_name text,
  url text,
  function_hash text,
  deployed_at timestamptz,
  -- E.164 -> SHA-256 of the item last written to the account's Sync map.
  map_item_hashes jsonb NOT NULL DEFAULT '{}',
  map_checked_at timestamptz,
  map_rewritten_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (url IS NULL OR url ~ '^https://')
);
SELECT voice_track_updated_at('safety_net_accounts');
SELECT voice_platform_table('safety_net_accounts');
