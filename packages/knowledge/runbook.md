# Runbook: facts and knowledge

## `knowledge.fact_unreadable`

Error line with `fact_id` and `kind`: a row in `org_facts` no longer passes the check the tools apply (it was written by hand, or by an older version). It is left out of getOrgHours, getServices and the facts endpoints, so callers never hear it. Fix or delete the row as the organization (`withOrg`); nothing else depends on it.

## searchKnowledge answers `unavailable`

The agent offers to take a message. It means neither the active index nor Postgres answered within `KNOWLEDGE_SEARCH.TIMEOUT_MS` (or Postgres, as the active index, failed once). Look for `knowledge.search_unavailable` (warn) with the adapter and the failure, and at the `search.index` breaker and health in `GET /v1/ops/health`. Every search failing at once with `knowledge.search_not_wired` (error) means the server built the service without its adapter lookup and failover: the wiring is `createKnowledgeService(services)` (README.md, "Wiring").

## Searches fall back to Postgres

`knowledge.search_fell_back` (warn), with the external index and the failure: Postgres answered instead, at full quality while its HNSW index stands. Each one counts toward the external index's breaker, which moves every search back to Postgres when it opens (7.6 "Failover"). Nothing to do for a few; many point at the index's own status page.

## Answers seem to ignore meaning, matching words only

Searches go by keyword alone while the question's embedding fails or is late (`knowledge.query_embedding_failed`, `knowledge.query_embedding_slow`, warn), and while the organization's spaces hold another model's vectors during a re-embed (QUESTIONS.md Q20). Check the `embeddings` breaker; a late embedding still fills the cache for the next time the question is asked.

## A re-embed after an embeddings switch

Every switch of the embeddings, automatic or an operator's, queues `knowledge.reembed` 10 seconds later, which queues `knowledge.reembed_org` for every organization with knowledge (QUESTIONS.md Q33). Each organization's Postgres generation n keeps answering, by keyword only, while n+1 fills with the new model's vectors; `search_index.progress` on the operator's stream (`GET /v1/ops/events/stream`) shows `building` with `chunks_indexed` of `chunks_total`, then `active` for n+1 and `retired` for n. Documents stay `ready` and send nothing. An organization's run that fails (the new embedder failing) is retried for about a day and resumes from its last saved batch; one that still fails is a dead letter, and the next daily drift run queues it again, or retry it by ID in `GET /v1/ops/jobs`. A switch back before the flip retires n+1 and leaves n as it was. Each run logs `knowledge re-embed done` with its outcome: `flipped`, `complete`, `superseded` (the embeddings switched again; that switch's run carries on) or `no_knowledge`.

## A FAQ or service isn't found by meaning

Its chunk is rewritten with each change and found by keyword at once; its vector comes from the `knowledge.embed_fact` job, keyed by the fact (QUESTIONS.md Q21). Look for that job in `GET /v1/ops/jobs`: it retries 5 times while the embedder fails, and a failed one can be retried by ID. FAQs and services saved before search was built get their chunk from the next daily drift run (04:13 UTC), and that run queues the organization's re-embed for any chunk still without its vector (QUESTIONS.md Q34).

## A document stays `processing`

Look at its `attempts` and `error` (`GET /v1/knowledge/documents/{id}`). With `stage` `extracting` and a `progress` set, it waits for the OCR queue (`knowledge.ocr`), which works one document at a time per runner; check that queue's age in `GET /v1/ops/jobs`. A retryable error (`embedding_unavailable`, `ocr_failed`, `internal_error`) is retried by the job up to 3 times, then the document fails and an admin may reprocess it. If the job went to the dead letters without settling the document (QUESTIONS.md Q18), retry the job by ID, or set nothing by hand: the daily drift job fails a document unchanged for a day as `processing_timeout` (`knowledge.document_stuck`), and an admin may then reprocess it (Q30).

## A document deletion stays `running`

`GET /v1/deletions/{id}` shows each store the deletion reached, with `verified_at` null on the one it couldn't finish. The job (`knowledge.delete_document`, keyed by the deletion) retries for about a day and the hourly sweep queues it again after that, so a deletion resumes on its own once the store answers. A day after the request the sweep logs `knowledge.deletion_overdue` (error) every hour: the privacy notice promises active systems purged within 24 hours. The job's failure says what is left (QUESTIONS.md Q25):

- `… of the document's objects in … could not be deleted` or `the document's objects are still listed in …`: the store refused some keys. Check that bucket's status and its credentials' delete permission.
- `the search index … holds spaces of the organization, but this build has no adapter for it`: the organization has spaces in an index this build doesn't code. Deploy a build that does, or drop those spaces through the index's own console and their `kb_index_state` rows as the organization.
- `the record lists stores this run did not check`: a store an earlier attempt began is no longer configured. Configure it again so the deletion can verify it is empty.

## After a point-in-time restore

The restore runbook's replay writes every deletion logged after the restore point back as `running` and its document as `deleting` (infra QUESTIONS.md Q2). The sweep at 23 minutes past each hour queues them; each runs every step again and logs its record afresh (QUESTIONS.md Q28). Reopen traffic only once `GET /v1/deletions/{id}` shows each of them `verified`.

## Log lines

- `the parser answered something the contract refuses` (error): the parser's answer failed `ExtractionSchema`. The document is retried as `internal_error`. Check the parser's version against the contracts.
- `the parser was killed on a document` (warn), with `kills`: at `PARSER_LIMITS.KILLS_BEFORE_FAILURE` the document fails as `parse_limit_exceeded` and is never tried again. Many of these point at a parser limit to tune (QUESTIONS.md Q11).
- `a document has an extraction file that does not parse; extracting again` (warn): the saved text was unreadable; the parser reads the original once more.
- `a knowledge document names a file that is in no store` (warn): `…/file` found the original in neither store. Check the upload's folder in both buckets.
- `knowledge.warm_failed` (warn), `knowledge.warm_slow` (info): the call's warm-up failed or took longer than `KNOWLEDGE_SEARCH.TIMEOUT_MS`. Calls go on; only their first search may be slower.
- `knowledge.deletion_overdue` (error): a document deletion still `running` past `DELETION_AND_BACKUPS.ACTIVE_SYSTEMS_PURGE_WITHIN_MS`; see "A document deletion stays `running`".
- `knowledge.deletion_recheck_found` (warn), with the stores: the recheck after the longest processing time found and deleted something a write racing the deletion left (QUESTIONS.md Q28). The record has the counts. Many of these point at a writer that doesn't check the document's status.
- `knowledge.deletion_without_document` (warn): a deletion's document has no row at all (a restore to before it existed). Its index entries and rows are checked; its files are left to the drift job's orphan sweep.
- `knowledge.document_stuck` (warn): the drift job failed a document no job had changed for a day (QUESTIONS.md Q30). One now and then is a runner killed mid-attempt; many point at the processing jobs' timeouts or the OCR queue's age.
- `knowledge.orphan_deleted` (info), with the store and the key: the drift job deleted an object no upload or document owned (QUESTIONS.md Q32).
- `knowledge.orphan_delete_failed` (warn): a store refused to delete an orphan; the organization's drift run fails and is tried again, and the next day's run tries the object again.
- `knowledge.drift_vectors_unchecked` (warn): the drift job couldn't read the active embedder (no `embeddings` binding), so it didn't check the organization's vectors. The other steps ran.
