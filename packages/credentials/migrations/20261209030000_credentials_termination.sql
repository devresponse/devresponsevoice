-- Trunk termination passwords (design 7.3 "termination credentials", 12 "rotated monthly"; contracts
-- Q244; docs/briefs/QUESTIONS.md Q7; QUESTIONS.md Q16, Q19). One row per version, keyed by trunk, with
-- no organization: a trunk may be the platform's, so the table is the platform role's only. The
-- password is envelope-encrypted as organization credentials are (7.5): a data key per row, wrapped by
-- the key wrapper and bound to the row by its context. A version is waiting (issued, not yet active),
-- active, or retired (replaced while waiting, or superseded once a newer one is active); a retired
-- row keeps no password. No foreign key to trunks: a trunk's row may be written after `issue` (prepare
-- makes the carrier's trunk first), and `remove` forgets a deleted trunk's versions.

CREATE TABLE termination_credentials (
  trunk_id text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  username text NOT NULL CHECK (username ~ '^[A-Za-z0-9_]+$'),
  password_ciphertext bytea,
  wrapped_data_key bytea,
  key_ref text,
  issued_at timestamptz NOT NULL,
  activated_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trunk_id, version),
  -- A retired row keeps no password; a live one always has one.
  CHECK ((retired_at IS NULL) = (password_ciphertext IS NOT NULL AND wrapped_data_key IS NOT NULL AND key_ref IS NOT NULL))
);

-- At most one waiting and one active version per trunk.
CREATE UNIQUE INDEX termination_credentials_waiting ON termination_credentials (trunk_id)
  WHERE activated_at IS NULL AND retired_at IS NULL;
CREATE UNIQUE INDEX termination_credentials_active ON termination_credentials (trunk_id)
  WHERE activated_at IS NOT NULL AND retired_at IS NULL;
-- The rotation job's work list: active versions by age.
CREATE INDEX termination_credentials_due ON termination_credentials (activated_at, trunk_id)
  WHERE activated_at IS NOT NULL AND retired_at IS NULL;

SELECT voice_track_updated_at('termination_credentials');
SELECT voice_platform_table('termination_credentials');
