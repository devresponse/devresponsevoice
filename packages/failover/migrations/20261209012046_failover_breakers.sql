-- The breakers' state (design 7.3; packages/db SCHEMA.md `vendor_health`: "W1-FAIL computes the
-- breakers from it and keeps any state of its own in its own table").
--
-- One row per breaker: the platform's default account has one per dependency and adapter, and each
-- organization account (one organization credential) has one, whatever adapter its samples came from
-- (contracts QUESTIONS.md Q70). The attempts of the breaker rule are the `vendor_health` rows of the
-- breaker's account with an `id` above `counted_after_id`, so opening or closing a breaker starts its
-- count again without deleting a sample. Every writer locks the row (`SELECT … FOR UPDATE`) before it
-- inserts the sample, so the samples of one breaker get increasing IDs in the order they were judged.
-- A platform table: only `voice_platform` reads or writes it.

CREATE TABLE failover_breakers (
  breaker_key text PRIMARY KEY,
  account_kind text NOT NULL CHECK (account_kind IN ('default', 'org')),
  -- Set for the default account only: the dependency and adapter the breaker is for.
  dependency text,
  adapter text,
  -- Set for an organization account only: the credential whose account it is.
  credential_id text,
  -- When it opened; null while closed.
  opened_at timestamptz,
  -- The last vendor_health row that no longer counts: the one that opened or closed the breaker.
  counted_after_id bigint NOT NULL DEFAULT 0,
  -- Failed probes in a row on the platform's own account (review item 63; BREAKER_RULE.FAILED_PROBES_IN_A_ROW).
  failed_probes_in_a_row integer NOT NULL DEFAULT 0 CHECK (failed_probes_in_a_row >= 0),
  -- When each call let through as the probe after OPEN_MS started (BREAKER_RULE.PROBES_AFTER_OPEN).
  probes_in_flight timestamptz[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT failover_breakers_account CHECK (
    (account_kind = 'default' AND dependency IS NOT NULL AND adapter IS NOT NULL AND credential_id IS NULL)
    OR (account_kind = 'org' AND dependency IS NULL AND adapter IS NULL AND credential_id IS NOT NULL)
  )
);
SELECT voice_track_updated_at('failover_breakers');
SELECT voice_platform_table('failover_breakers');
