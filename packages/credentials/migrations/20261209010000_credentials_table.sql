-- Organization credentials (design 7.5, 8, 12; packages/db SCHEMA.md `credentials`; contracts Q5, Q73).
-- One row per version: a save adds a version with the same ID and route token, and marks the one
-- before superseded; a superseded version stays readable for the calls that started on it. Secrets
-- are envelope-encrypted: AES-256-GCM with a data key per row, wrapped by the key wrapper (KMS), the
-- row bound by the wrapping context. The operator's defaults are environment variables, never rows.
--
-- Two departures from SCHEMA.md, recorded in packages/credentials/QUESTIONS.md:
--   Q1: `route_token` is unique among a credential's current versions, not across every row, since
--       every version of a credential carries the same token (contracts Q73).
--   Q2: `quota_told_at`, when the owners were last emailed that the account's quota ran out, so
--       repeated quota failures email them at most once a day (contracts Q74).

CREATE TABLE credentials (
  id text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  org_id text NOT NULL REFERENCES orgs (id),
  vendor text NOT NULL CHECK (vendor IN ('openai', 'twilio', 'ultravox', 'elevenlabs', 'telnyx')),
  public_fields jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(public_fields) = 'object'),
  secret_ciphertext bytea NOT NULL,
  wrapped_data_key bytea NOT NULL,
  key_ref text NOT NULL,
  webhook_secret_ciphertext bytea,
  route_token text NOT NULL,
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'valid', 'invalid')),
  validated_at timestamptz,
  quota_told_at timestamptz,
  superseded_at timestamptz,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version),
  UNIQUE (org_id, id, version)
);

-- One current version per organization and vendor.
CREATE UNIQUE INDEX credentials_current_per_vendor ON credentials (org_id, vendor)
  WHERE superseded_at IS NULL AND removed_at IS NULL;
-- A route token names one credential: unique among current versions (QUESTIONS.md Q1).
CREATE UNIQUE INDEX credentials_current_route_token ON credentials (route_token)
  WHERE superseded_at IS NULL AND removed_at IS NULL;
-- Every version of one credential shares its token; tokens are 192 random bits, so no two credentials share one.
CREATE INDEX credentials_route_token ON credentials (route_token);
-- The operator's list and the daily re-check read current versions by status.
CREATE INDEX credentials_current_status ON credentials (status, id)
  WHERE superseded_at IS NULL AND removed_at IS NULL;

SELECT voice_track_updated_at('credentials');
SELECT voice_org_table('credentials');
