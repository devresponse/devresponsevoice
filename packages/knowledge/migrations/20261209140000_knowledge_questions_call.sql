-- An unanswered question is what the caller asked on one call (10.3 noteUnansweredQuestion), so it
-- belongs to that call as F2's call child tables do: the key stops a row naming another organization's
-- call, and deleting the call for good (10.4 "Calls": delete; 12) takes its questions with it
-- (QUESTIONS.md Q1).

ALTER TABLE kb_unanswered_questions
  ADD FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE;
CREATE INDEX kb_unanswered_questions_call ON kb_unanswered_questions (org_id, call_id);
