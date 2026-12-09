-- The evaluator's lease and the alerts' states (W1-OPS; design 13.4 "Paging and response"; docs/briefs
-- QUESTIONS.md Q31; packages/observability QUESTIONS.md Q4, Q5).
--
-- The evaluator runs on a timer in every runner copy, one copy at a time: the copy holding the lease
-- row evaluates, and renews it each run; another takes over once it lapses. `first_run_at` is when
-- any evaluator first ran on this database, so a switch that never reported fires only once the
-- evaluator has run for that switch's staleAfterMs, and a fresh deploy doesn't page at once.
--
-- One alert row per alert key (`switch:job_queue`): whether it fires, since when, when its condition
-- last turned false, and whether its fired and resolved pages went out. A page that couldn't be sent
-- is sent on the next run. `summary` is the page's text: codes, names, counts and times only, never a
-- caller's number, name or words (12). Both are platform tables.

CREATE TABLE observability_evaluator (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  holder text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  first_run_at timestamptz NOT NULL,
  last_run_at timestamptz NOT NULL
);
SELECT voice_platform_table('observability_evaluator');

CREATE TABLE observability_alerts (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.:-]{0,127}$'),
  rule text NOT NULL,
  firing boolean NOT NULL,
  fired_at timestamptz NOT NULL,
  -- When the condition last turned false while firing; it resolves once false for long enough.
  false_since timestamptz,
  resolved_at timestamptz,
  summary text NOT NULL,
  runbook text NOT NULL,
  fired_page_sent_at timestamptz,
  resolved_page_sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (firing OR resolved_at IS NOT NULL)
);
SELECT voice_track_updated_at('observability_alerts');
SELECT voice_platform_table('observability_alerts');
