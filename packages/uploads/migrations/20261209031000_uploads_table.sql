-- Signed uploads (design 8 `uploads`, 10.9 "Signed uploads", 12; packages/db SCHEMA.md `uploads`;
-- contracts src/domains/uploads.ts, QUESTIONS.md Q177 to Q192). One row per upload, from the signed
-- PUT URL to its attachment. Deleted when its owner releases it, or by the 24-hour cleanup when it was
-- never attached: rows go before objects (contracts Q179). Nothing has a foreign key to it (Q191).
--
-- Two columns beyond SCHEMA.md, recorded in packages/uploads/QUESTIONS.md:
--   Q2: `declared_size_bytes`, the size POST /v1/uploads was given, which the API shows until
--       /complete reads the real one (`size_bytes`).
--   Q3: `storage_id`, the object store that signed the PUT URL and holds the staging object and the
--       final copy, so /complete and the cleanup reach the store the file is in after a failover
--       (7.1: new writes go to the active store; reads try both).
-- `file_name` is the user's own words (contracts Q183): it never leaves this row.

CREATE TABLE uploads (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES orgs (id),
  kind text NOT NULL CHECK (kind IN ('knowledge_document', 'greeting')),
  file_name text NOT NULL CHECK (length(btrim(file_name)) > 0),
  declared_type text NOT NULL,
  declared_size_bytes bigint NOT NULL CHECK (declared_size_bytes > 0),
  checked_type text CHECK (checked_type IN ('pdf', 'docx', 'txt', 'md', 'wav', 'mp3')),
  size_bytes bigint CHECK (size_bytes > 0),
  staging_key text NOT NULL,
  final_key text,
  storage_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'rejected', 'attached')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  -- The checked type, size and final key are set together, by /complete, on ready and attached uploads only.
  CONSTRAINT uploads_checked_together CHECK (
    (status IN ('ready', 'attached')) = (checked_type IS NOT NULL)
    AND (checked_type IS NULL) = (size_bytes IS NULL)
    AND (checked_type IS NULL) = (final_key IS NULL)
  )
);

-- The cleanup finds uploads that are not attached and whose 24 hours are up.
CREATE INDEX uploads_expiring ON uploads (expires_at) WHERE status <> 'attached';
-- liveKeys reads every live upload of one organization.
CREATE INDEX uploads_org_status ON uploads (org_id, status);

SELECT voice_track_updated_at('uploads');
SELECT voice_org_table('uploads');
