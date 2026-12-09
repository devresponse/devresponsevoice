-- Call events an engine sent by webhook (9.1 4b; 10.1; contracts QUESTIONS.md Q260), kept for the
-- runner that follows the call: once per provider event ID within the call, in the order given.
-- CallHandoff.deliverEvents writes them in call setup's transaction; the runner reads them past its
-- cursor (call_state.state) and deletes them when it finishes the call. Deleted with their call.
CREATE TABLE call_engine_events (
  org_id text NOT NULL REFERENCES orgs (id),
  call_id text NOT NULL,
  event_id text NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  event jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (call_id, event_id),
  FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CHECK (jsonb_typeof(event) = 'object')
);

CREATE INDEX call_engine_events_call_seq ON call_engine_events (call_id, seq);

SELECT voice_org_table('call_engine_events');
