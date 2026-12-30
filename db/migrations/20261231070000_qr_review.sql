-- qr: what the review of 30 December 2026 added (design 22.1, 22.3, 22.4).

ALTER TABLE qr.codes
  -- The origin the code's address was made with, so the address on paper is always the one shown.
  -- Null: made before this column; such a code shows the server's origin of today.
  ADD COLUMN origin text CHECK (origin ~ '^https?://[^/]+$'),
  -- Set by an operator: the code leads nowhere until an operator lifts it, whatever its organization does.
  ADD COLUMN blocked_at timestamptz;

-- Where a code, or the public business page, led before each change and since. Only ever added to: the
-- audit log keeps no addresses, and somebody has to be able to say where a printed code led.
CREATE TABLE qr.target_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  -- Null: the change was of the public business page.
  code_id text,
  actor text NOT NULL,
  old_target text CHECK (old_target IN ('url', 'profile')),
  old_url text,
  new_target text CHECK (new_target IN ('url', 'profile')),
  new_url text,
  at timestamptz NOT NULL,
  FOREIGN KEY (org_id, code_id) REFERENCES qr.codes (org_id, id) ON DELETE CASCADE
);
CREATE INDEX target_changes_of_code ON qr.target_changes (org_id, code_id, id DESC);
SELECT voice.org_table('qr.target_changes');
