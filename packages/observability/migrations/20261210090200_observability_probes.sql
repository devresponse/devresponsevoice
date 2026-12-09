-- Synthetic probe call results (W1-OPS; design 13.4 "Detection"; docs/briefs QUESTIONS.md Q32, Q33;
-- packages/observability QUESTIONS.md Q7). One row per probe call placed: the engine and carrier
-- adapters, whether it passed, the first check that failed, the agent's first turn's time, and the
-- test organization's call ID when Voice recorded the call. Nothing said on the call is kept. The
-- probes ring the operator's own test organization, so this is a platform table; rows older than 30
-- days are deleted by `observability.roll_up`.

CREATE TABLE observability_probes (
  id text PRIMARY KEY,
  placed_at timestamptz NOT NULL,
  engine text NOT NULL,
  carrier text NOT NULL,
  ok boolean NOT NULL,
  failure text CHECK (failure ~ '^[a-z][a-z0-9_]{0,63}$'),
  latency_ms integer CHECK (latency_ms >= 0),
  call_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ok = (failure IS NULL))
);
SELECT voice_platform_table('observability_probes');

CREATE INDEX observability_probes_placed_at ON observability_probes (placed_at DESC);
