# Runbook: facts and knowledge

## `knowledge.fact_unreadable`

Error line with `fact_id` and `kind`: a row in `org_facts` no longer passes the check the tools apply (it was written by hand, or by an older version). It is left out of getOrgHours, getServices and the facts endpoints, so callers never hear it. Fix or delete the row as the organization (`withOrg`); nothing else depends on it.

## searchKnowledge answers `unavailable`

Until search is built (docs/briefs/W1-KNOW.md, the next pull request), every search answers `unavailable` and the agent offers to take a message.

## A document stays `processing`

Look at its `attempts` and `error` (`GET /v1/knowledge/documents/{id}`). With `stage` `extracting` and a `progress` set, it waits for the OCR queue (`knowledge.ocr`), which works one document at a time per runner; check that queue's age in `GET /v1/ops/jobs`. A retryable error (`embedding_unavailable`, `ocr_failed`, `internal_error`) is retried by the job up to 3 times, then the document fails and an admin may reprocess it. If the job went to the dead letters without settling the document (QUESTIONS.md Q18), retry the job by ID, or set nothing by hand: the drift job fails it.

## Log lines

- `the parser answered something the contract refuses` (error): the parser's answer failed `ExtractionSchema`. The document is retried as `internal_error`. Check the parser's version against the contracts.
- `the parser was killed on a document` (warn), with `kills`: at `PARSER_LIMITS.KILLS_BEFORE_FAILURE` the document fails as `parse_limit_exceeded` and is never tried again. Many of these point at a parser limit to tune (QUESTIONS.md Q11).
- `a document has an extraction file that does not parse; extracting again` (warn): the saved text was unreadable; the parser reads the original once more.
- `a knowledge document names a file that is in no store` (warn): `…/file` found the original in neither store. Check the upload's folder in both buckets.
