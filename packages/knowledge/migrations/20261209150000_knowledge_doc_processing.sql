-- What document processing keeps on its document (7.7 "Lifecycle", "Limits"; QUESTIONS.md Q11, Q12):
-- - `parse_kills`: how many times the parser was killed on this document. At
--   PARSER_LIMITS.KILLS_BEFORE_FAILURE it fails as `parse_limit_exceeded` and is never tried again,
--   across job attempts and reprocessing, so a bomb can't crash-loop the parser.
-- - `progress_event_at`: when the last `knowledge_document.progress` event went out, so a document
--   sends at most one every DOC_PROGRESS_EVENT_MIN_INTERVAL_MS, whichever runner works it.

ALTER TABLE kb_docs
  ADD COLUMN parse_kills int NOT NULL DEFAULT 0 CHECK (parse_kills >= 0),
  ADD COLUMN progress_event_at timestamptz;
