-- What W1-KNOW's dead man's switches read (design 13.4 "Detection"; contracts `DEAD_MANS_SWITCHES`;
-- QUESTIONS.md Q41).
--
-- `queued_document` reports, every minute, the wait of the oldest document queued for processing: by
-- the database's clock, from its `updated_at`, the time it was queued (created, or sent back to be
-- processed again; nothing else changes a queued row). This index answers it from the queued rows
-- alone. `search_outbox` reads `kb_index_outbox_pending` (created_at of the rows not applied).
CREATE INDEX kb_docs_queued ON kb_docs (updated_at) WHERE status = 'queued';

-- `storage_reconciler` beats once a daily drift run (`knowledge.drift`) has finished every
-- organization it queued, the storage reconciliation with it. Each organization's drift job, once
-- every step is done, records the run here: one row per organization, the last run it finished. It
-- then counts the organizations that finished that run, after its own commit, so the last of them to
-- finish counts them all.
CREATE TABLE kb_drift_state (
  org_id text PRIMARY KEY REFERENCES orgs (id),
  run_id text NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kb_drift_state_run ON kb_drift_state (run_id);
SELECT voice_org_table('kb_drift_state');
