-- call_commands.status in the contracts' words (contracts src/domains/calls.ts CallCommandStatusSchema;
-- design 8, 9.1 "Transfer", 10.3 "queued"): queued, running, done and failed. The table was created
-- with `pending` as its default, and an index for it, before the contract named the statuses (briefs
-- QUESTIONS.md Q22). Nothing writes commands before W1-RUN and W1-TOOLS, so no row should hold
-- `pending`; one that does is moved to `queued` first.
UPDATE call_commands SET status = 'queued' WHERE status = 'pending';
ALTER TABLE call_commands ALTER COLUMN status SET DEFAULT 'queued';
ALTER TABLE call_commands ADD CONSTRAINT call_commands_status_known
  CHECK (status IN ('queued', 'running', 'done', 'failed'));
DROP INDEX call_commands_pending;
CREATE INDEX call_commands_open ON call_commands (call_id, created_at) WHERE status IN ('queued', 'running');
