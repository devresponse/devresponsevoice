-- Each index outbox row names the external index it is for (design 7.6 "Writes"; QUESTIONS.md Q36).
-- Writers add one row per external space that holds the generation, so a backfill or a resync can
-- target one index, and an index that fails keeps its rows without holding back another's. A row
-- without an adapter, as deletion step 1 wrote before this column, needs no applying: the deletion's
-- own job removes the document from every external index and checks a count of zero (7.7 step 2), so
-- the applier marks such rows applied.

ALTER TABLE kb_index_outbox ADD COLUMN adapter text;

DROP INDEX kb_index_outbox_org_pending;
CREATE INDEX kb_index_outbox_org_pending ON kb_index_outbox (org_id, adapter, id) WHERE applied_at IS NULL;
