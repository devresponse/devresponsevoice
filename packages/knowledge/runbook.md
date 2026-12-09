# Runbook: facts and knowledge

## `knowledge.fact_unreadable`

Error line with `fact_id` and `kind`: a row in `org_facts` no longer passes the check the tools apply (it was written by hand, or by an older version). It is left out of getOrgHours, getServices and the facts endpoints, so callers never hear it. Fix or delete the row as the organization (`withOrg`); nothing else depends on it.

## searchKnowledge answers `unavailable`

The agent offers to take a message. It means neither the active index nor Postgres answered within `KNOWLEDGE_SEARCH.TIMEOUT_MS` (or Postgres, as the active index, failed once). Look for `knowledge.search_unavailable` (warn) with the adapter and the failure, and at the `search.index` breaker and health in `GET /v1/ops/health`. Every search failing at once with `knowledge.search_not_wired` (error) means the server built the service without its adapter lookup and failover: the wiring is `createKnowledgeService(services)` (README.md, "Wiring").

## Searches fall back to Postgres

`knowledge.search_fell_back` (warn), with the external index and the failure: Postgres answered instead, at full quality while its HNSW index stands. Each one counts toward the external index's breaker, which moves every search back to Postgres when it opens (7.6 "Failover"). Nothing to do for a few; many point at the index's own status page.

## Answers seem to ignore meaning, matching words only

Searches go by keyword alone while the question's embedding fails or is late (`knowledge.query_embedding_failed`, `knowledge.query_embedding_slow`, warn), and while the organization's spaces hold another model's vectors during a re-embed (QUESTIONS.md Q20). Check the `embeddings` breaker; a late embedding still fills the cache for the next time the question is asked.

## A FAQ or service isn't found by meaning

Its chunk is rewritten with each change and found by keyword at once; its vector comes from the `knowledge.embed_fact` job, keyed by the fact (QUESTIONS.md Q21). Look for that job in `GET /v1/ops/jobs`: it retries 5 times while the embedder fails, and a failed one can be retried by ID. FAQs and services saved before search was built have no chunk until they are next changed.

## A document stays `processing`

Look at its `attempts` and `error` (`GET /v1/knowledge/documents/{id}`). With `stage` `extracting` and a `progress` set, it waits for the OCR queue (`knowledge.ocr`), which works one document at a time per runner; check that queue's age in `GET /v1/ops/jobs`. A retryable error (`embedding_unavailable`, `ocr_failed`, `internal_error`) is retried by the job up to 3 times, then the document fails and an admin may reprocess it. If the job went to the dead letters without settling the document (QUESTIONS.md Q18), retry the job by ID, or set nothing by hand: the drift job fails it.

## Log lines

- `the parser answered something the contract refuses` (error): the parser's answer failed `ExtractionSchema`. The document is retried as `internal_error`. Check the parser's version against the contracts.
- `the parser was killed on a document` (warn), with `kills`: at `PARSER_LIMITS.KILLS_BEFORE_FAILURE` the document fails as `parse_limit_exceeded` and is never tried again. Many of these point at a parser limit to tune (QUESTIONS.md Q11).
- `a document has an extraction file that does not parse; extracting again` (warn): the saved text was unreadable; the parser reads the original once more.
- `a knowledge document names a file that is in no store` (warn): `…/file` found the original in neither store. Check the upload's folder in both buckets.
- `knowledge.warm_failed` (warn), `knowledge.warm_slow` (info): the call's warm-up failed or took longer than `KNOWLEDGE_SEARCH.TIMEOUT_MS`. Calls go on; only their first search may be slower.
