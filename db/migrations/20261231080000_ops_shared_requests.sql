-- ops: what the copies of the edge and the chat must agree on about requests (db/README.md, "ops";
-- packages/api-kit shared-stores.ts, which owns both tables): the first answer to each Idempotency-Key,
-- and the counts of the rate limits. Without them each copy would keep its own.

-- One row per Idempotency-Key in use. `key` is a SHA-256 of the caller, the organization, the method, the
-- path and the header, and `body` is sealed with a key made from the same text, so a row says nothing
-- about whose it is and its answer can't be read here: it may hold a secret shown once.
CREATE TABLE ops.request_answers (
  key text PRIMARY KEY CHECK (length(key) = 43),
  fingerprint text NOT NULL,
  -- The run that holds the key: only it may write the answer or let the key go.
  claim uuid NOT NULL,
  -- While `status` is null the request runs, until then at the latest: a copy that died lets it go here.
  claimed_until timestamptz NOT NULL,
  status smallint CHECK (status BETWEEN 100 AND 599),
  headers jsonb CHECK (jsonb_typeof(headers) = 'object'),
  body text,
  expires_at timestamptz NOT NULL,
  CHECK ((status IS NULL) = (headers IS NULL) AND (status IS NULL) = (body IS NULL))
);
CREATE INDEX request_answers_expires ON ops.request_answers (expires_at);
SELECT voice.platform_table('ops.request_answers');

-- One row per limited source and window. `key` is a SHA-256, never an address. Unlogged: the counts are
-- written often, matter for minutes, and may be lost in a crash.
CREATE UNLOGGED TABLE ops.request_counts (
  key text NOT NULL CHECK (length(key) = 43),
  window_ends_at timestamptz NOT NULL,
  hits bigint NOT NULL CHECK (hits > 0),
  PRIMARY KEY (key, window_ends_at)
);
CREATE INDEX request_counts_window ON ops.request_counts (window_ends_at);
SELECT voice.platform_table('ops.request_counts');
