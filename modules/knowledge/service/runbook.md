# Runbook: facts and knowledge

## `knowledge.fact_unreadable`

Error line with `fact_id` and `kind`: a row in `knowledge.facts` no longer passes the check the tools apply (it was written by hand, or by an older version). It is left out of getOrgHours, getServices and the facts endpoints, so callers never hear it. Fix or delete the row as the organization, as the knowledge module (`withKnowledge`); a `service` row is the appointments module's copy, so fix the service there and let its event rewrite it; nothing else depends on it.

## searchKnowledge answers `unavailable`

The agent offers to take a message. It means neither the active index nor Postgres answered within `KNOWLEDGE_SEARCH.TIMEOUT_MS` (or Postgres, as the active index, failed once). Look for `knowledge.search_unavailable` (warn) with the adapter and the failure, and at the `search.index` breaker and health in `GET /v1/ops/health`. Every search failing at once with `knowledge.search_not_wired` (error) means the server built the service without its adapter lookup and failover: the wiring is `createKnowledgeService(services)` (README.md, "Wiring").

## Searches fall back to Postgres

`knowledge.search_fell_back` (warn), with the external index and the failure: Postgres answered instead, at full quality while its HNSW index stands. Each one counts toward the external index's breaker, which moves every search back to Postgres when it opens (7.6 "Failover"). Nothing to do for a few; many point at the index's own status page.

## Answers seem to ignore meaning, matching words only

Searches go by keyword alone while the question's embedding fails or is late (`knowledge.query_embedding_failed`, `knowledge.query_embedding_slow`, warn), and while the organization's spaces hold another model's vectors during a re-embed (QUESTIONS.md Q20). Check the `embeddings` breaker; a late embedding still fills the cache for the next time the question is asked.

## A re-embed after an embeddings switch

Every switch of the embeddings, automatic or an operator's, queues `knowledge.reembed` 10 seconds later, which queues `knowledge.reembed_org` for every organization with knowledge but those the kit deleted, whose knowledge waits for their purge (QUESTIONS.md Q33, Q42). Each organization's Postgres generation n keeps answering, by keyword only, while n+1 fills with the new model's vectors; `search_index.progress` on the operator's stream (`GET /v1/ops/events/stream`) shows `building` with `chunks_indexed` of `chunks_total`, then `active` for n+1 and `retired` for n. Documents stay `ready` and send nothing. An organization's run that fails (the new embedder failing) is retried for about a day and resumes from its last saved batch; one that still fails is a dead letter, and the next daily drift run queues it again, or retry it by ID in `GET /v1/ops/jobs`. A switch back before the flip retires n+1 and leaves n as it was. Each run logs `knowledge re-embed done` with its outcome: `flipped`, `complete`, `superseded` (the embeddings switched again; that switch's run carries on), `no_knowledge`, or `org_deleted` (the kit deleted the organization; nothing was embedded).

## A FAQ or service isn't found by meaning

Its chunk is rewritten with each change and found by keyword at once; its vector comes from the `knowledge.embed_fact` job, keyed by the fact (QUESTIONS.md Q21). Look for that job in `GET /v1/ops/jobs`: it retries 5 times while the embedder fails, and a failed one can be retried by ID. FAQs and services saved before search was built get their chunk from the next daily drift run (04:13 UTC), and that run queues the organization's re-embed for any chunk still without its vector (QUESTIONS.md Q34).

## A document is `ready` with a warning that it is found by its words only

The embedder failed while the document was processed (QUESTIONS.md Q43). The log line `document saved by keyword only` names the cause: `auth` means the OpenAI key is missing or wrong, `quota` that its account has no credit. Fix that, then `POST /v1/ops/search-index/orgs/{id}/resync` queues the organization's re-embed at once; otherwise its own retries or the next daily drift run do. The warning goes once every chunk has its vector.

## A document stays `processing`

At stage `indexing` with progress 100, it is saved and waits for the active external index to confirm its chunks (QUESTIONS.md Q16): see "The search index outbox is behind". Otherwise, look at its `attempts` and `error` (`GET /v1/knowledge/documents/{id}`). With `stage` `extracting` and a `progress` set, it waits for the OCR queue (`knowledge.ocr`), which works one document at a time per runner; check that queue's age in `GET /v1/ops/jobs`. A retryable error (`embedding_unavailable`, `ocr_failed`, `internal_error`) is retried by the job up to 3 times, then the document fails and an admin may reprocess it. If the job went to the dead letters without settling the document (QUESTIONS.md Q18), retry the job by ID, or set nothing by hand: the daily drift job fails a document unchanged for a day as `processing_timeout` (`knowledge.document_stuck`), and an admin may then reprocess it (Q30).

## The search index outbox is behind

Only while an external index (turbopuffer, Kosha) holds spaces: with Postgres the only index there is no outbox at all. `GET /v1/ops/search-index` shows `outbox_lag_seconds`, the age of the oldest row not yet sent (the dead man's switch, 13.4), and each organization's spaces. Each write queues its organization's `knowledge.index_sync`, which retries for about an hour and a half while an index fails; `knowledge.index_sweep` queues it again every 5 minutes after that, so the outbox catches up on its own once the index answers (QUESTIONS.md Q37). `knowledge.index_sync_failed` (warn) names the index and the failure: check that index's status page and the `search.index` breaker in `GET /v1/ops/health`. Searches meanwhile fall back to Postgres; documents saved meanwhile wait in `indexing` and become ready when the sync confirms them, or fail after a day as `search_index_sync_failed`, which an admin may reprocess. `knowledge.index_adapter_missing` (error) means the organization has spaces in an index this build doesn't code: deploy a build that does.

## Preparing an external index, and switching to it

Make the adapter Ready in the `search.index` binding (QUESTIONS.md Q39: W1-FAIL's prepare refuses this dependency). Within 5 minutes the sweep starts a space for every organization with knowledge, and each sync fills and verifies its organization's. `GET /v1/ops/search-index` shows every space go from `building` to `active`, and `search_index.progress` on the operator's stream shows each one's progress. Switch (`drv ops failover search.index`) once every organization's space is `active`: an organization whose space isn't is answered by Postgres meanwhile, and its new documents become ready only once the index confirms them. Going back to Postgres is instant.

## Resyncing an organization's index

`POST /v1/ops/search-index/orgs/{id}/resync` (QUESTIONS.md Q40) rebuilds the organization's space in each external index from Postgres: Postgres answers it until the index verifies the new space. It also queues the organization's re-embed run, which gives any chunk without the active embedder's vector its vector; while Postgres is the only index, that run is all it does. The daily drift job does the same on its own for a space that differs from Postgres (`knowledge.index_drift`).

## A dead man's switch pages

The package reports three switches (13.4 "Detection"; QUESTIONS.md Q41). W1-OPS pages on a report too old (no report for 5 minutes, 26 hours for `storage_reconciler`) or an age too high.

- `search_outbox`: the age of the oldest index outbox row not applied passed 15 minutes. See "The search index outbox is behind". A stale report means `knowledge.dead_mans_switches`, every minute, isn't running: check the runners and the job's failures in `GET /v1/ops/jobs`.
- `queued_document`: a document has waited in `queued` more than 30 minutes, which is the `knowledge.process` queue not keeping up or not running: check its age and the runners in `GET /v1/ops/jobs`, and the parser's health. A document whose job went to the dead letters stays queued until the drift job fails it after a day; retry the job by ID to process it sooner. A stale report: as for `search_outbox`, the same job reports both.
- `storage_reconciler`: no daily drift run has finished every organization for 26 hours. Find the run's `knowledge.drift_org` jobs in `GET /v1/ops/jobs` (keyed by organization): one that failed for good holds the beat back, and its error says which step (an orphan a store refused, `knowledge.orphan_delete_failed`; an external index that failed the comparison, `knowledge.index_drift_unchecked`). Retry it by ID once the cause is fixed; its run beats when it finishes. One that is still waiting from an earlier run takes the new run's place, so that day's run never beats: the next day's does, once the queue keeps up. If `knowledge.drift` itself failed (it tries twice more, 15 minutes apart), the next day's run at 04:13 UTC starts afresh.

## A document deletion stays `running`

`GET /v1/deletions/{id}` shows each store the deletion reached, with `verified_at` null on the one it couldn't finish. The job (`knowledge.delete_document`, keyed by the deletion) retries for about a day and the hourly sweep queues it again after that, so a deletion resumes on its own once the store answers. A day after the request the sweep logs `knowledge.deletion_overdue` (error) every hour: the privacy notice promises active systems purged within 24 hours. The job's failure says what is left (QUESTIONS.md Q25):

- `… of the document's objects in … could not be deleted` or `the document's objects are still listed in …`: the store refused some keys. Check that bucket's status and its credentials' delete permission.
- `the search index … holds spaces of the organization, but this build has no adapter for it`: the organization has spaces in an index this build doesn't code. Deploy a build that does, or drop those spaces through the index's own console and their `knowledge.index_state` rows as the organization.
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
- `knowledge.index_sync_failed` (warn), with the index and the failure: an index refused the outbox's rows, which wait for it; see "The search index outbox is behind".
- `knowledge.index_adapter_missing` (error): an organization's outbox rows or spaces name an index this build doesn't code.
- `knowledge.index_unverified` (warn), with the counts: a building space took all its rows but differs from Postgres (`expected`, `counted`, `missing` of the sampled IDs). It stays building, Postgres answers, and it is compared again every 5 minutes; the daily drift job rebuilds it. Many point at the index losing writes.
- `knowledge.index_verify_failed`, `knowledge.index_confirm_failed`, `knowledge.index_drift_unchecked` (warn): the index failed while a space was compared, documents were confirmed, or the drift job compared it. Each is tried again by the next run.
- `knowledge.index_drift` (warn), with the counts: the drift job found a space that differs from Postgres and rebuilt it (QUESTIONS.md Q38).
- `knowledge drift run finished` (info), with the run and its organization count: the last organization of a daily drift run finished, and `storage_reconciler` beat.
- `knowledge.switch_unreported` (warn), with the switch: a report couldn't be saved (the database refused it). The switch goes stale and pages if the next ones fail too.
