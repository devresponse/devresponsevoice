-- qr: QR codes that open a website or the organization's public business page (design 22; db/README.md, "qr").
-- Worker role: none; the edge serves it all.
--
-- Links out of this module: org_id into core.orgs. Nothing outside qr points in here.
--
-- Events (qr.outbox): none yet.

SELECT voice.create_module('qr');

CREATE TABLE qr.codes (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES core.orgs (id),
  -- What the printed code holds after /q/. A deleted code keeps its row, so its slug is never given again.
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[2-9a-hjkmnp-z]{10}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  target text NOT NULL CHECK (target IN ('url', 'profile')),
  -- Kept while target is 'profile', so switching back brings it back.
  target_url text CHECK (target_url ~ '^https?://'),
  enabled boolean NOT NULL DEFAULT true,
  -- The printed sign.
  template text NOT NULL DEFAULT 'signal' CHECK (template IN ('signal', 'front_desk', 'night')),
  size text NOT NULL DEFAULT 'a4' CHECK (size IN ('a4', 'a5', 'a6', 'a7')),
  mark text NOT NULL DEFAULT 'name' CHECK (mark IN ('name', 'none')),
  message text CHECK (char_length(message) BETWEEN 1 AND 80),
  language text NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'es', 'fr', 'hi', 'ja', 'pt', 'uk', 'zh')),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CONSTRAINT codes_url_target_has_url CHECK (target <> 'url' OR target_url IS NOT NULL)
);
CREATE INDEX codes_newest ON qr.codes (org_id, id DESC) WHERE deleted_at IS NULL;
SELECT voice.track_updated_at('qr.codes');
SELECT voice.org_table('qr.codes');

-- Scans of a code per day, in the organization's time zone. A count only: nothing about who scanned.
-- Apart from qr.codes, so a scan doesn't touch the code's own row.
CREATE TABLE qr.scan_days (
  org_id text NOT NULL,
  code_id text NOT NULL,
  day date NOT NULL,
  scans bigint NOT NULL CHECK (scans > 0),
  last_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, code_id, day),
  FOREIGN KEY (org_id, code_id) REFERENCES qr.codes (org_id, id) ON DELETE CASCADE
);
SELECT voice.org_table('qr.scan_days');

-- One row an organization, made at its first change.
CREATE TABLE qr.org_settings (
  org_id text PRIMARY KEY REFERENCES core.orgs (id),
  -- The organization's public business page, which codes with target 'profile' open.
  profile_url text CHECK (profile_url ~ '^https?://'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT voice.track_updated_at('qr.org_settings');
SELECT voice.org_table('qr.org_settings');
