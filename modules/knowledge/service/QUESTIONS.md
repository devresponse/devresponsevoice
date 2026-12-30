# Questions: W1-KNOW

What the design and the brief don't answer, with the reading this package takes (AGENTS.md rule 9). Each is flagged in the pull request that introduces it.

### Q1. Where are unanswered questions kept?

**Design.** 10.3 `noteUnansweredQuestion` "keeps the question, with the call it was asked on, for the organization to add the answer". Design 8 and `packages/db/SCHEMA.md` give it no table, and 10.4 no endpoint to read them.

**Reading.** A table of this package's own, `kb_unanswered_questions` (`org_id`, `call_id`, the question, `created_at`), with forced row-level security, IDs prefixed `unq_` (core `ID_PREFIXES` has none: `newPrefixedId`). It references its call on `(org_id, call_id)` with `ON DELETE CASCADE`, as F2's call child tables do (integrator's review of #79): a question is what the caller asked on that call, so deleting the call for good takes it, and the key stops a row naming another organization's call. A nightly purge by the organization's transcript retention follows (briefs QUESTIONS.md Q14). No route reads them yet: a list for the knowledge screen needs a catalog route (design 10.4), which is the integrator's. The db spec should list the table (integrator).

### Q2. How are the weekly hours stored?

**Design.** 8 `org_facts` has kind `hours` and a payload "in the shape of its kind"; `PUT /v1/hours` replaces them whole.

**Reading.** One `hours` row per organization (a partial unique index), whose payload holds every interval: `{ weekly: [{ day, opens, closes }] }`. The time zone is `orgs.timezone`, never a copy. Closures, services and FAQs are one row each.

### Q3. What ID does a service fact get?

**Design.** SCHEMA.md `org_facts.id`: "`fact_…`. A service fact's ID is the service ID the tools use." Core `ID_PREFIXES` has both `orgFact` (`fact`) and `service` (`svc`).

**Reading.** A service fact is `svc_…`, the ID getServices, findOpenings and bookAppointment pass around; hours, closures and FAQs are `fact_…`.

### Q4. What does `GET /v1/hours` answer before any hours are set?

**Design.** `HoursSchema` requires `updated_at`; contracts Q121 says such an organization is never open.

**Reading.** `periods: []`, with `updated_at` the time the organization was enabled for Voice (`orgs.created_at`).

### Q5. The API's service and hours shapes are narrower than the tools'

**Design.** The contracts' `OfferedService` and `ToolServiceSchema` carry a price, a price note and a duration that may be null; `ToolOpeningIntervalSchema` allows `closes: '24:00'` (contracts Q22). The catalog's `ServiceCreate` has no price or price note and requires `duration_minutes`, and `OpeningHours.closes` is a `LocalTime`, which can't be `24:00`.

**Reading.** A service made or changed through the API has a null price and price note; a PATCH keeps whatever price a service had. Hours past midnight can't be entered through the API until the catalog accepts `24:00`. Both need a catalog change (an additive one: optional `price`, `price_note`, and `24:00` for `closes`), which is the integrator's. Every fact is still checked with the tools' schemas before it is stored, so the API refuses with 422 what getOrgHours or getServices couldn't show (an interval that closes before it opens, a closure that ends before it starts).

**Since (contracts change, 2026-12-09).** The catalog now has `price` and `price_note` on a service's read, create and patch, which the routes fill. `closes` writes midnight at the end of the day as `00:00`; the stored hours keep `24:00`, as the tools do, and the routes map one to the other.

### Q6. What must the organization purge call to remove an organization's knowledge?

**Design.** Briefs QUESTIONS.md Q14: W1-API's purge deletes this package's rows with every organization table, and its objects by prefix; dropping the organization's spaces in an external index waits for Wave 3's adapters. 7.7 "Organization purge": "the same machinery drops its index spaces, deletes its prefixes in a loop, deletes its rows in batches, rebuilds the HNSW index".

**Reading.** For the integrator to turn into a contract before W1-API's purge pull request. In this order:

1. **Index spaces.** For every `kb_index_state` row of the organization whose `adapter` isn't `postgres`, `SearchIndex.dropSpace({ orgId, generation, fingerprint })` on that adapter (`adapter('search.index', row.adapter)`), then `count(space)` reads 0. Postgres has no spaces: its rows go in step 2. Until Wave 3 no such row exists. Proposed contract: this package exports `dropKnowledgeSpaces(services, orgId)`, which does exactly this and throws while an index fails, so the purge retries.
2. **Rows**, in batches by `org_id`, children first: `kb_vectors`, `kb_chunks`, `kb_index_outbox`, `kb_index_state`, `kb_docs`, `org_facts`, `kb_unanswered_questions`. Each batch counts first and compares, as 7.7 step 3 does, because a delete that row-level security filters away reports zero rows. Then `REINDEX INDEX CONCURRENTLY` on `kb_vectors`' HNSW indexes (named `kb_vectors_hnsw_*`) once the purge is large.
3. **Objects.** Every key under `orgs/{org_id}/` in every store that may hold one (contracts `storesThatMayHold`: all but a Coded store; contracts Q268) (the documents' folders are `uploadFolder`'s `orgs/{org}/files/{upload}/`), verified by listing nothing back.

No `deletions` row per document: the organization's own record covers them.

**Since (contracts Q257).** This is now the contract `KnowledgePurge`, implemented by `PgKnowledgePurge` (`src/purge.ts`, factory `createKnowledgePurge`), which passes `knowledgePurgeContract`: `dropSpaces` does step 1 and answers one `search_index` record per index, and `afterPurge` rebuilds nothing (Q19).

### Q7. Where do the chunks of FAQs and services live?

**Design.** 7.6 indexes "the organization's documents, FAQs and services", and `IndexedChunk.kind` is `document`, `faq` or `service`; SCHEMA.md's `kb_chunks.doc_id` is required and references `kb_docs`, which only documents have.

**Reading.** `kb_chunks` gets a `kind` and a `fact_id` referencing `org_facts` (`ON DELETE CASCADE`); `doc_id` is set exactly for documents and `fact_id` exactly for FAQs and services. A fact chunk's `IndexedChunk.docId` is its fact's ID, so removing a FAQ from an external index is a remove by `docId` like a document's. The db spec needs the two columns (integrator).

### Q8. How does a chunk belong to an index generation?

**Design.** 7.6 "Generations": generation n+1 is written while n answers, by keyword only during a re-embed; SCHEMA.md's `kb_vectors` has one row per chunk and fingerprint. Contracts Q92: the search index suite "assumes `kb_vectors` keeps one vector per generation", and its generations test writes one chunk ID in two generations with the same fingerprint.

**Reading.** `kb_vectors` has one row per chunk and generation (key `(chunk_id, generation)`, with the generation's fingerprint), and a chunk is in a generation exactly when it has a row for it. The row's `embedding` may be null: a chunk written while a re-embed runs is in the old generation by keyword only, as 7.6 says that generation answers. The db spec needs the column and the nullable embedding (integrator).

### Q9. One HNSW index, or one per fingerprint?

**Design.** SCHEMA.md `kb_vectors`: "one partial HNSW index per active fingerprint (7.6)". A fingerprint is known only when an embedder is bound, and `voice_app` can't create indexes.

**Reading.** One HNSW index on every row (`kb_vectors_hnsw`, inner product), made by the migration; searches filter by organization and generation. A partial index for a new fingerprint is a migration the integrator adds when a model change is planned, then the old one is dropped.

### Q10. Does `CREATE EXTENSION vector` belong to this package?

**Design.** 4.4: Postgres 18 "pgvector included"; no F2 migration creates the extension.

**Reading.** This package's first knowledge migration runs `CREATE EXTENSION IF NOT EXISTS vector`, which needs the migrating user to be allowed to (the image's Postgres superuser is).

### Q11. What are the parser's page, character, chunk and per-page OCR limits?

**Design.** 7.7 "Limits, to tune on real files": 60 s per document for text, a per-page timeout for OCR, 512 MB to 1 GB per child, images up to about 16 megapixels, the page count checked before extraction, and "caps on characters and chunks per document", with no numbers for the last four. Contracts Q95 and Q96 left them out of constants.ts, and the per-page OCR timeout is an open item for Yuri.

**Reading.** `DOCUMENT_PARSE_LIMITS` in `src/processing.ts`: `PARSER_LIMITS.DOCUMENT_TIMEOUT_MS`, memory at the upper bound (1,000 MB, so a legitimate large file isn't killed; the container is the backstop), `PARSER_LIMITS.MAX_IMAGE_PIXELS`, and this package's own 1,000 pages, 2,000,000 characters and 30,000 ms per OCR page (the extractor suite's default, Q96). `MAX_CHUNKS_PER_DOCUMENT` is 5,000, past which the document fails as `content_too_large` at the chunking stage. A 25 MB PDF of text is far under all of them. To tune on real files with Yuri.

### Q12. How does the OCR queue get "lower priority than first passes"?

**Design.** 7.7: scanned pages "go to a separate OCR queue with low concurrency". The brief: "a job of its own with lower priority than first passes". pg-boss priorities order jobs within one queue only.

**Reading.** A queue of its own, `knowledge.ocr`, worked one job at a time per runner (`concurrency: 1`), next to `knowledge.process` at two (the parser's "one or two files at a time"). OCR reads one page per parser call, saving the extraction file after each page, so a retry resumes where it stopped and progress moves per page. Kills count per document across both queues.

### Q13. How large is a chunk?

**Design.** 7.6 searches the top 8 chunks and trims the result to 380 tokens; 7.7 keeps "one table row per line, so a price stays beside its service". No chunk size is given.

**Reading.** At most `CHUNK_MAX_TOKENS` = 100 tokens by `knowledgeTokens`, so three or more of the best passages fit in a result. A chunk never crosses a page (its `page` is exact); paragraphs and lines are packed whole while they fit, and only a line over the cap is split at sentence ends, then between words. No overlap. To tune against the labelled question set (7.6 "Ranking quality").

### Q14. How is a chunk's language chosen?

**Design.** 8 `kb_chunks.language` (`en` or `fr`) picks the full-text configuration; 7.7 doesn't say how it is set.

**Reading.** Per chunk, by counting common English and French words (accented letters count for French); a tie, or no common word, is English. Search queries match both configurations (search-postgres Q1), so a wrong guess costs stemming, not the match.

### Q15. Where are the extracted text and the OCR output kept?

**Design.** 7.7: "The extracted text is saved with the document's files"; deletion step 4 deletes "the original, the extracted text and the OCR output" under the file prefix.

**Reading.** One object, `{file prefix}extracted.json`, under the upload's folder (`uploadFolder`), written to the active store through `withFailover('storage')` and read from each store in turn. It holds every page (text and source, OCR confidence), the warnings, the pages flagged for OCR and those still waiting. OCR rewrites it after each page, so it is also the OCR output. `GET …/text` joins its pages with blank lines. A retry or reprocess reuses it, so the parser never reads a file twice once it has answered; a stored file that doesn't parse is read again from the original.

### Q16. When is a document "confirmed in the active index"?

**Design.** 7.7: `ready` when "its chunks are confirmed in the active search index"; 7.6: the Postgres adapter needs no writes.

**Reading.** While Postgres is the active index, the commit that saves the chunks and vectors is the confirmation, so the `indexing` stage ends with that transaction setting `ready`. The chunks of every live generation are written in that transaction: with vectors where the generation holds the current embedder's fingerprint, by keyword only otherwise (Q8), so a document processed during a re-embed is searchable in both. An organization's first document creates its generation 1 (`kb_index_state`, adapter `postgres`, active). The same transaction writes the outbox rows for every external space (Q36). While an external index is the active one and holds the organization's active space, the save leaves the document `processing` at stage `indexing`, progress 100 (the stage's event went out when indexing began), and the outbox's sync makes it `ready`, with its event, once that space's `presentIds` holds every chunk of it that has a vector in the space's generation. While that index fails, the document waits; after a day without a change the drift job fails it as `search_index_sync_failed`, retryable (Q30). A document saved during a re-embed has its vectors only in the new generation, which the active external space doesn't hold, so the next sync makes it ready at once, and that index finds it once the new generation's space is verified after the flip (Q38); Postgres finds it by keyword meanwhile.

### Q17. What do `…/text` and `…/file` answer while a document is being deleted, or before its text exists?

**Design.** 7.7: "calls stop using the document at that commit"; a document is gone (404) once its purge is verified. Nothing is said for the text and file routes in between.

**Reading.** 404 from the commit that accepts the deletion, as the files are on their way out (the document itself still reads as `deleting`). `…/text` answers 409 `conflict` until extraction has saved the text. Reprocess is accepted only for a `failed` document whose error is retryable, and keeps the saved extraction and the kill count.

### Q18. What happens when the job's last attempt dies without settling the document?

**Design.** 7.7: once automatic retries are used up the document is `failed` and reprocess tries again.

**Reading.** A failure the run sees settles the document: a final code fails it at once; a retryable one is kept as its last error while the job retries, and fails it on the job's last attempt (`attempt > retry.limit`). An attempt that the runner kills outright (its timeout, a crash) can't settle anything, and after the last one the document would stay `processing`. The drift job fails documents left `processing`, and `queued`, with `processing_timeout`, retryable (Q30).

### Q19. Who rebuilds the HNSW index after a large purge?

**Design.** 7.7: "A large purge rebuilds the HNSW index with `REINDEX INDEX CONCURRENTLY` before vacuum". `KnowledgePurge.afterPurge` is where W1-KNOW would do it (contracts Q257).

**Reading.** Nothing to rebuild for now. Searches never read `kb_vectors_hnsw` (search-postgres Q3), so its state after a purge doesn't touch search quality. The service roles also can't `REINDEX` an index they don't own, and `REINDEX … CONCURRENTLY` can't run inside the transaction every query runs in. `afterPurge` logs the rows deleted and returns, and autovacuum, tightened on `kb_chunks` and `kb_vectors`, reclaims the space. For Yuri: drop the HNSW index, since exact search is the plan up to 20,000 chunks per organization, or keep it for a future large-organization path. If it stays and should be rebuilt, that is an operator step in the runbook, run as the database owner.

### Q20. What does a search do while the question's embedding fails or is slow?

**Design.** 7.6 "Search" embeds the question, "cached 10 minutes per organization and text", and gives the index 300 ms; it says nothing of the embedding's own time or failure. The OpenAI adapter waits up to 30 s, sized for documents' batches. 20.5 W1-KNOW: keyword-only search works while embeddings are switched.

**Reading.** A search waits at most `QUERY_EMBEDDING_WAIT_MS` (1,000 ms, this package's own number, to tune on real calls) for the embedding. Past it, or when the embedding fails, every space is searched by keyword alone, as during a re-embed, rather than refused. A late embedding carries on and fills the cache, so the same question asked again gets the hybrid search. The wait counts toward no breaker; only the embedder's own failures do, inside failover. The question isn't embedded at all while no space holds the active embedder's vectors (a re-embed after a switch). The cache keeps at most `QUERY_EMBEDDING_CACHE_MAX` (1,000) questions per process, the oldest going first, each for the model that made it.

### Q21. What are the chunks of FAQs and services, and when are they written?

**Design.** 7.6 searches "documents, FAQs and services", and the tool's passages have kinds `faq` and `service` (contracts ToolPassage); Q7 put their chunks in `kb_chunks`. Nothing says what their text is, or when it is written.

**Reading.** One chunk per FAQ or service, rewritten in the transaction of every create and change through `/v1/faqs` and `/v1/services`: a FAQ is its question with its answer on the next line; a service is its name, description, duration and price, a sentence each ("Haircut. A wash, cut and style. 45 minutes. Price: 40.00 CAD."). The new chunk joins every live generation at once by keyword, so a change is searchable from its commit and the old text never again. The `knowledge.embed_fact` job (stately per fact, retried 5 times) adds its vector where the generation holds the embedder's model, and an organization's first chunk starts its generation 1. Deleting the fact deletes its chunk. Hours and closures have no chunk: getOrgHours gives them. FAQs and services saved before search was built get their chunk from the daily drift job, with the same embedding job. External indexes get a fact's chunk through the outbox like a document's (Q36): a change or a deletion removes the old chunk from every external space by `docId` = the fact's ID (Q7), and the embedding job upserts the new chunk with its vector.

### Q22. Who answers when Postgres is the active index and fails, or when the active index has no space of the organization?

**Design.** 7.6 "Failover": "An external search that fails or passes its timeout is answered by Postgres instead". The contract: searchKnowledge "refuses with `unavailable` when neither the index nor Postgres answered in time".

**Reading.** With Postgres active, a failed or late search is refused as `unavailable` at once, never asked of Postgres a second time. An external index that holds no space of the organization yet (still filling from the outbox) is passed over for Postgres, which holds everything, and that is no failure. Postgres as the fallback gets its own `KNOWLEDGE_SEARCH.TIMEOUT_MS`, so a search waits at most twice that after the embedding. An organization with no active space anywhere (nothing indexed yet) gets no passages without any index being asked. `warm` holds the call's start at most `KNOWLEDGE_SEARCH.TIMEOUT_MS`; a slower warm-up carries on alone and counts only if it fails.

### Q23. What does `POST /v1/knowledge/search` answer?

**Design.** 10.4 "Knowledge" lists the route. The catalog calls it "Search the organization's documents as the agent does", takes a `query` and a `limit` of 1 to 50, and answers results of `{ document_id, chunk_id, text, page, score }`.

**Reading.** The agent's own search: the same embedding, active index, timeout and Postgres fallback, asking the index for `limit` chunks (`KNOWLEDGE_SEARCH.TOP_K` without one), answered best first with the index's score, untrimmed. Only document chunks: a result names its document, so FAQs and services, which the agent also gets, are left out here, as are documents that aren't `ready`. Neither index answering is 503 `unavailable`. The question's embedding is cached for that request only: the cache belongs to the service the tools use.

### Q24. What is the legal hold that deletion step 1 checks? (for Yuri)

**Design.** 7.7 "Deletion" step 1: "One transaction checks for a legal hold". The table under it keeps bucket locks and longer backups "only under a documented legal hold". No section, table, contract or route says what a hold is, who sets one, or what a held document's delete answers.

**Reading.** Nothing can be held yet, so every delete goes ahead: the step-1 transaction has the place for the check (`startDeletion`) and nothing to read. When holds get a data model (a design change, then a contract change: a column or table naming what is held, and who may set and lift it), a held document's delete is refused with 409 `conflict` before anything changes. Until then a hold is an operator's step outside Voice, as the design's bucket and backup holds are.

**Decided** (Yuri, 9 December 2026, item 16 of the open decisions after Wave 1): as read.

### Q25. When is a deletion `failed`?

**Design.** Contracts `DeletionStatusSchema`: `failed` "when a store could not be verified". 7.7: "Every step can safely run twice, so a crash resumes the purge"; the privacy notice promises active systems purged within 24 hours.

**Reading.** This package never writes `failed`, since nothing could take a failed deletion further: no route or job retries one. A store that can't be verified keeps the deletion `running`: the job retries for about a day (30 attempts, backing off to an hour), the hourly sweep queues it again after that, and from `DELETION_AND_BACKUPS.ACTIVE_SYSTEMS_PURGE_WITHIN_MS` after the request the sweep logs `knowledge.deletion_overdue` as an error each hour, for whoever is on call. A deletion verifies only once every store its record lists is verified, so a store an earlier attempt began that this build no longer lists (its settings removed) keeps it running too, as does an external index holding spaces of the organization without an adapter in this build.

### Q26. What does `DELETE /v1/knowledge/documents/{id}` answer, and for which documents?

**Design.** 10.4 and 7.7 step 1: 202 with a `deletion_id`.

**Reading.** A document in any status may be deleted, `queued` and `processing` included: processing checks the status in each of its transactions and stops at the next one (16 "deleting a document mid-processing cancels it"). Asked again while the deletion runs, it answers 202 with the same `deletion_id` and queues that deletion's job again; a second job of it never starts while one is queued or running. Once verified, the document is gone, so the route answers 404, as every document route does. The actor is the caller's kit user, an operator acting as the organization included. A deletion log that refuses the `running` entry fails the request with 503 and nothing changes.

### Q27. What does step 1 write to the index outbox?

**Design.** 7.7 step 1 writes "the outbox rows"; the search index goes "through the outbox (7.6), coalesced per document", because a delete by filter is applied before the other writes of the same request, "so a stale upsert sent with the delete would bring the document back". Step 2: "A pg-boss job removes the document from the external search index, when one is live, and checks for a count of zero".

**Reading.** Step 1 deletes the document's pending outbox rows and writes one `remove` row per external space that isn't retired, with `doc_id` and no `chunk_id` (remove by document), each naming its index (Q36). The outbox's sync sends nothing else for the document after it (Q37). The deletion doesn't wait for the applier: its job removes the document from every external index holding a space of the organization, retired generations included, and checks a count of zero for each, so a deletion finishes even while the outbox is paused (7.7 "Restores"). An upsert already on its way when step 1 commits is caught by the recheck (Q28). Postgres needs no outbox row: its rows are step 3.

### Q28. How is a write that raced the deletion caught, and what does a restore's replay leave for the job?

**Design.** 7.7: "Processing writes re-check the document's status in the same transaction, and the job sweeps once more after the longest processing time, so a write racing the delete is caught." infra QUESTIONS.md Q2: the replay writes each logged deletion back as `running` with no stores, and sets the document to `deleting`; the owners' sweeps finish them.

**Reading.** The database can't be raced: processing locks the document and stops once it is `deleting`. The files and an external index can: an OCR pass saves its text after each page, and an outbox write may be in flight. So the transaction that verifies the deletion queues `knowledge.recheck_deletion` to run `DELETION_RECHECK_AFTER_MS` after the request: the longest processing attempt (the OCR job's 3,600 s timeout) plus 10 minutes. It runs steps 2 to 4 again. Anything it finds is deleted and added to that store's counts in the record, with the store's new `verified_at`, and logged (`knowledge.deletion_recheck_found`, warn); finding nothing changes nothing and logs nothing. After a restore's replay, the job marks the document `deleting` again where it isn't, releases its upload again (the restore brought the row back), replaces its outbox rows again, and runs every step; the record gets each store's counts afresh. A deletion whose document has no `kb_docs` row at all (restored to before it existed) checks the index and the database, and its files, which no row owns any more, are the drift job's orphans (7.7 "Orphans").

### Q29. What does a deleted document's tombstone keep?

**Design.** 7.7 step 5: it "clears the content columns, leaving a tombstone with IDs only"; 8 `kb_docs`: "After a purge, a tombstone that keeps IDs only".

**Reading.** The row keeps its ID, organization, upload ID, type, status (`deleting`), attempts and kill count, and when it was made, changed and purged (`purged_at`). The title, file prefix (the upload's folder, which `uploadFolder` gives again from the upload ID), stage, progress, error, warnings and page, OCR page and chunk counts are cleared. Every read of documents leaves tombstones out, so the document answers 404, and the agent's search never read anything but `ready` documents.

### Q30. When does the drift job take a document for stuck?

**Design.** Q18: a job attempt the runner kills outright can't settle its document, so after the last one it stays `processing`. 7.7 measures orphaned files by "the longest processing time"; nothing measures a stuck document.

**Reading.** A document `queued` or `processing` whose row hasn't changed for `STUCK_DOCUMENT_MS` (24 hours) fails as `processing_timeout`, retryable, with its `knowledge_document.failed` event and the stage it was in, so an admin may reprocess it. The longest processing time (the OCR job's 3,600 s, about 4 hours over its retries) is too short a test: a document waiting its turn on the OCR queue, which takes one document at a time per runner, changes nothing while it waits. Every stage and every OCR page changes the row, so a day without a change means no job holds it. `queued` is included because a first pass killed before it claimed the document leaves it there, and nothing else could move it. The row is locked and read again before it fails, so a job that moved it meanwhile keeps it. A document saved and waiting for the active external index (stage `indexing`, progress 100, Q16) fails as `search_index_sync_failed` instead, retryable too.

### Q31. How long are unanswered questions kept?

**Design.** 12 keeps "transcripts, turns and summaries" 1 year, or the organization's setting; an unanswered question is what a caller said on a call (Q1). W1-API's nightly retention purge leaves other owners' tables to them.

**Reading.** As the organization's transcripts: deleted by the daily drift job once older than its `transcript_retention_days`, or 1 calendar year as the database counts it (as W1-API's purge counts it), measured from when the question was noted. Deleting a call for good takes its questions with it at once (Q1).

### Q32. Which objects does the drift job take for orphans?

**Design.** 7.7 "Orphans": the daily drift job "lists each organization's file prefix in both stores, compares it with `kb_docs` and `uploads`, and deletes and logs any object older than the longest processing time plus the staging window". Contracts `UploadService.liveKeys` gives the folders uploads own.

**Reading.** The organization's file prefix is `orgs/{org}/files/`, where every upload has its folder (`uploadFolder`); recordings and staging keys lie outside it and are never listed. An object is owned when its key is in the folder of a live upload (`liveKeys`) or of a document that isn't a tombstone (a document being deleted has released its upload, and its files wait for deletion step 4). The owners are read before the listing. An object no one owns is deleted once older than `ORPHAN_AFTER_MS`: the longest processing time (`LONGEST_PROCESSING_MS`) plus the staging window, read as the 24 hours an upload finished but never attached keeps its folder (`UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS`), the longer of the windows 10.9 names. Each deletion is logged with its key (IDs only). A store that fails to delete one keeps it for the next run, and that organization's run fails, so the job tries again.

### Q33. What does the re-embed after an embeddings switch do, and when?

**Design.** 7.1 "Embeddings": "Switch, then re-embed into a new index generation in the background (7.6); keyword search answers meanwhile". 7.3: an embeddings switch "queues the re-embed". 7.6 "Generations": generation n+1 is written while n answers, by keyword only during a re-embed; "each organization flips to n+1 once its counts match, and n is dropped"; documents stay `ready` and silent. modules/ops/failover QUESTIONS.md Q14: the owning package exports the switch's effect, called after every switch commits.

**Reading.** `embeddingsSwitchEffect(send)` is the `embeddings` entry of W1-FAIL's `SwitchEffects`. After every switch (automatic, an operator's failover, a switch back) it sends `knowledge.reembed` to start `REEMBED_AFTER_SWITCH_MS` (10 s, twice `BINDING_LOOKUP.CACHE_TTL_MS`) after the switch, so every process's lookup has read the new binding by then; that job queues `knowledge.reembed_org` for every organization with a Postgres generation but those the kit deleted (Q42). Both are `stately` (one waiting, one running; per organization for the second), so a switch during a run gets one more run. Each run reads the active embedder's fingerprint and: when the active generation already holds that model, retires any building generation (a switch back before the flip) and only mends (Q34); when a building generation holds it, carries on filling it; otherwise starts the next generation number, never reusing a retired one, with every chunk in it by keyword only. It embeds the chunks without a vector, 64 at a time through `withFailover('embeddings', …, { orgId })` (the organization's own key, contracts Q17), each batch saved in its own transaction, so a failed run resumes where it stopped. When the embedder answering has another fingerprint, the embeddings switched again: the run stops as `superseded` and that switch's run carries on. Once every chunk of the organization holds its vector in n+1, one transaction makes n+1 `active` (its `chunk_count` and `verified_at` set) and n `retired`; n's vectors are then deleted in batches. Writes made meanwhile go to every live generation already (Q16, Q21), and a chunk saved while n+1 started, whose transaction didn't see it, joins it at the next pass. Up to three passes per run; after that the run fails and its retry carries on.

### Q34. What mends a chunk that lacks the active embedder's vector?

**Design.** 7.6 "Generations" leaves a chunk by keyword only in a generation while a re-embed runs. A document embedded by the model a switch replaced, and saved after the flip, would stay so in the active generation, found by keyword only, and nothing in the design brings its vector.

**Reading.** The same run as Q33 fills the active generation when it holds the active embedder's model, and records its counts. Every write that leaves a chunk by keyword only in a live generation queues `knowledge.reembed_org` in its transaction: a document's save, and a FAQ's or service's embedding job, when some live generation holds another model's vectors. During a re-embed that run finds nothing more to do than its own; after a stale save it embeds the chunks. The daily drift job (step 5, not for an organization the kit deleted: Q42) counts the chunks without the active embedder's vector, all of them when no generation holds that model, and queues the run when any are, which also covers a re-embed that went to the dead letters and a FAQ whose embedding job gave up.

### Q35. Where does `search_index.progress` go?

**Design.** The brief: "`search_index.progress` goes to the operator's stream through `domain(services, 'platformEvents')` (Q27)". Contracts Q27 and the catalog give the event audience `org`, emitted "in the organization's transaction with the `kb_index_state` change", on the operator's stream only; `EventSink<PlatformTransaction>` (`platformEvents`) emits operator events only and rejects an organization's.

**Reading.** Through `domain(services, 'events')`, in the organization's transaction that changes its `kb_index_state` row, as contracts Q27 and the catalog say; the catalog keeps it off the organization's stream and webhooks. For a Postgres generation: `building` when it starts (`chunks_indexed` 0), then at most one every `DOC_PROGRESS_EVENT_MIN_INTERVAL_MS` (3 s) while it fills, timed by the run, which is the only one filling it; `active` with its counts when it flips or is verified, and `retired` for the one it replaces. `chunks_indexed` is the chunks holding the generation's vectors; `chunks_total` the organization's chunks. The brief's `platformEvents` would refuse the event, so this departs from its words, not from its intent (the operator's stream).

### Q36. What does an index outbox row name, and what of a row that names no index?

**Design.** 8 `kb_index_outbox`: "org_id, generation, operation (upsert, remove, drop space), chunk or document ID, created_at, applied_at". 7.6 "Writes": "Every chunk change writes a row to `kb_index_outbox` in the same transaction. A job applies the rows to the active external index". 7.6 "Switching to an external index": the backfill "starts from a mark in the outbox".

**Reading.** Each row also names its index, in an `adapter` column this package adds (`migrations/20261210060000_knowledge_outbox_adapter.sql`): a write adds one row per external space (index and generation) that isn't retired, in the transaction of the change, and queues the organization's `knowledge.index_sync` there too. So a backfill or a resync can fill one index alone, and an index that fails keeps its own rows without holding back another's. "The active external index" is read as every external index holding a space of the organization: one kept Ready as the fallback must be current to take traffic. The writes are a document's save (the removal of the chunks an earlier run saved, then an upsert of each new chunk in the spaces of the generations holding its vector), a FAQ's or service's change or deletion (the removal of its old chunk) and its embedding job (the upsert of the new one), deletion step 1 (Q27), and the re-embed (each vector it saves, Q38). A row that names no index can only be a deletion's removal written before the column; that deletion's own job removes the document from every external index and checks a count of zero (7.7 step 2), so the sync marks such a row applied and sends nothing for it. Postgres never has rows: it searches its own tables.

### Q37. How does the sync apply an index's rows?

**Design.** 7.6 "Writes": "upserts by chunk ID, deletes by chunk or document, and dropping a whole space"; "It coalesces rows per document: an upsert that a later delete supersedes is dropped, and an upsert and a delete for one document never share a request". 7.6 "Failover": "Pending writes wait in the outbox until the index is back".

**Reading.** `knowledge.index_sync` (stately per organization: one waits and one runs, so a write made while it runs gets one more run) takes each index's pending rows, oldest first, `OUTBOX_BATCH` (500) at a time, and coalesces them per space: rows before the last `drop_space` are moot, and an upsert that a later removal of its document or of itself supersedes is dropped. What is left goes as separate requests, in this order: the drop, the removals by document, the removals by chunk, `ensureSpace`, then upserts of `UPSERT_BATCH` (100) chunks, each read from Postgres when it is sent, with its vector in the space's generation, so a row never carries stale text (a chunk deleted since, one without a vector there yet, and one of a document being deleted are left out). Vectors go as pgvector keeps them, in single precision. A batch is marked applied once the index took it; a run that fails sends it again, which leaves the index as one run would. A retired space takes only its drop. An index that fails keeps its rows, and the run fails once every other index is done (`knowledge.index_sync_failed`), so the job retries, 10 times over about an hour and a half; `knowledge.index_sweep`, every 5 minutes, queues the organization again after that, until the index is back. Nothing is ever sent for an organization the kit deleted: its pending rows are marked applied, so no write can bring back a space its purge dropped (7.7 "Organization purge"), and it is never backfilled, compared or resynced.

### Q38. When is an external space searched, and when is it compared with Postgres again?

**Design.** 7.6 "Switching to an external index": the backfill "then verifies the counts". 7.6 "Drift": "A daily job compares each organization's chunk count, and a sample of IDs, between Postgres and the active index. It re-syncs any organization that differs". 7.6 "Generations": "Each organization flips to n+1 once its counts match, and n is dropped".

**Reading.** A space starts `building`: a backfill, a resync, or a re-embed's new generation, which gets a building space in each external index holding one of the organization's, filled with each vector as the re-embed saves it. Searches skip a building space, and Postgres answers (Q22). Once its rows are all applied and its Postgres generation is the active one, the sync compares it: the chunks that must be there (those with a vector in the generation, documents being deleted left out) by count, and `ID_SAMPLE` (20) of them chosen at random through `presentIds`. When both match, the space becomes `active` with its count and `verified_at`, and searches use it from then on; when not, it stays building, the log says by how much (`knowledge.index_unverified`), and the sweep has it compared again every 5 minutes. When a Postgres generation is retired (a re-embed's flip, or a switch back), its external spaces are retired with it and dropped. The daily drift job (step 6) compares every space of the active generation that has taken all its rows: a match records its count and `verified_at` again; a difference is logged (`knowledge.index_drift`) and the space rebuilt from Postgres (dropped, then every chunk sent again), building meanwhile, so Postgres answers until it verifies again. A write made since the comparison defers the rebuild to the next run. `search_index.progress` (Q35) shows an external space `building` when it starts, at most one every 3 seconds while a sync fills it, counted from the sync's start, then `active` when verified and `retired` with its generation.

### Q39. How does an external index get its spaces, and who makes it Ready? (for the integrator)

**Design.** 7.6 "Switching to an external index": "`drv ops prepare search.index --adapter turbopuffer` creates the spaces and backfills every organization from Postgres … and then verifies the counts. `drv ops failover search.index` switches". modules/ops/failover QUESTIONS.md Q8: W1-FAIL's prepare answers 409 for `search.index`, since "its backfill and verification belong to the search index package (7.6), which should mark the adapter Ready when verified".

**Reading.** Every external index that is Ready or Live in the binding is kept current: an organization with knowledge and no space in it at its active generation gets one. The sweep finds such organizations within 5 minutes, and the sync starts the space in one transaction (its `drop_space` row, then an upsert of every chunk holding a vector: that row is the mark, and any later write follows it in the outbox), applies it and verifies it (Q38). A Coded index gets nothing. So an operator prepares an index by making it Ready; `GET /v1/ops/search-index` then shows each organization's space go from `building` to `active`, and once every one is active the operator switches. An organization's first document, which starts its generation 1, gets its space the same way; Postgres answers it meanwhile. For the integrator: no contract lets this package mark an adapter Ready, and W1-FAIL's prepare refuses `search.index`, so making an index Ready is today a hand edit of the binding (as W1-FAIL's prepare already says for adapters it can't check). A proposal: W1-FAIL's prepare of `search.index` runs the adapter's `check` and marks it Ready, which starts this backfill, and a switch to it waits until every organization's space is verified, which a small knowledge contract could answer (`searchIndexReadiness(adapter)`: organizations with knowledge, and those verified).

### Q40. What do the operator's search index routes answer and do?

**Design.** 10.4 "Search index": "`GET /v1/ops/search-index` (active adapter, each organization's generation and counts, outbox lag); `POST /v1/ops/search-index/orgs/{id}/resync`". docs/briefs QUESTIONS.md Q15: "Resync queues the rebuild of one organization's index from the database and answers 202 … While Postgres is the active index there is nothing to rebuild … the builder records what the route does then".

**Reading.** `GET` answers the binding's active adapter; every organization's spaces, Postgres generations and external spaces alike, retired ones included until a purge removes them, ordered by organization, index and generation, in one answer without paging; and the outbox's lag, the age in seconds of the oldest row not applied (13.4's dead man's switch), 0 when there is none. A Postgres generation's `chunk_count` is read live (the chunks holding a vector in it); an external space's is what it took so far while building, and what it held when last verified once active (`verified_at` says when). `POST …/resync` answers 404 for an organization that doesn't exist and 409 for one the kit deleted. Otherwise it answers 202 once it has rebuilt, from Postgres, the organization's space at its active generation in each external index that holds a live space of it or is Ready or Live (building, so Postgres answers until each is verified again), and queued the organization's re-embed run, which embeds any chunk lacking the active embedder's vector in Postgres (Q33, Q34). While Postgres is the only index, that run is all the route does: Postgres's rows are its index, and there is no space to rebuild.

### Q41. How do the package's three dead man's switches report?

**Design.** 13.4 "Detection" lists, among the dead man's switches, "the search index outbox's oldest row, the oldest queued document, the daily storage reconciler". 7.6 "Freshness": "The age of the oldest unapplied outbox row is a dead man's switch (13.4)". Contracts `DEAD_MANS_SWITCHES` (contracts QUESTIONS.md Q269) gives each its owner, how often it reports and when it fires: `search_outbox` every minute, firing past 15 minutes; `queued_document` every minute, firing past 30 minutes; `storage_reconciler` "a beat after the daily drift job's every organization ran, the storage reconciliation with it", firing after 26 hours without one. Reports go through packages/db's `reportDeadMansSwitch`.

**Reading.**

- `knowledge.dead_mans_switches` runs every minute (`exclusive`, no retries: the next minute is the retry) and, as the platform, measures both ages across every organization by the database's clock, to `clock_timestamp()`, the clock that stamps the rows and times the reports: `search_outbox` from the `created_at` of the oldest index outbox row not applied, and `queued_document` from the `updated_at` of the oldest document in `queued`. That is the time it was queued, created or sent back by `…/reprocess`: nothing else changes a queued document (there is no route that renames one), and its `created_at` would count a reprocessed document's first wait too. Each is 0 when nothing waits. A measurement that fails reports neither, so both go stale and page after 5 minutes. A partial index on queued documents (migration `20261210070000_knowledge_dead_mans_switches.sql`) and the outbox's own on pending rows answer both from the rows that wait alone. Rows of an organization the kit deleted count until its sync marks them applied (Q37), which the sweep queues within 5 minutes.
- `storage_reconciler`: `knowledge.drift` hands each `knowledge.drift_org` it queues the run, `{ id, orgs }`: the drift job's ID, the same across its retries so a retry continues its run, and how many organizations it queued. Once every step of an organization's drift is done, the storage reconciliation (step 4) among them, its job records the run in `kb_drift_state` (one row per organization: the last run it finished; an organization table, so the organization purge deletes it with the rest), commits, then counts the organizations that finished that run. The one that finds them all beats; the last to commit always does, since its count runs after every other commit, and two finishing together may both beat, which is the same report twice. An organization whose drift fails for good holds the beat back, and so does one whose job from an earlier run was still waiting and took the new run's place (`exclusive` per organization): the next day's run beats once the queue keeps up, and a day with no beat at all pages after 26 hours, as it should. A run with no organization to visit beats at once. A drift queued outside a run (no `run` in its data) records and beats nothing. The count reads every row of the run, so each organization's finish costs one index scan of at most as many rows as there are organizations.
- The drift job now visits every organization but those whose purge has started (a `deletions` row of subject `org`): their rows and objects are the purge's to delete and check, so no drift step races the purge, and no run writes a row of the organization after it. A purge started while a run is under way can still meet that organization's drift job: a `kb_drift_state` row it writes while the purge works on that table fails the purge's count-then-check (`orgs.purge` fails once with `kb_drift_state: counted …, deleted …, 1 left`, which is harmless), and the retry deletes it, but one written after the purge has passed that table stays, holding a run ID and a time and nothing of the organization's. The purge sweep (03:47 UTC) starts its purges before the drift lists organizations (04:13 UTC).
- For the integrator: `kb_drift_state` and the index `kb_docs_queued` are new in SCHEMA.md's terms, as is the outbox's `adapter` column (Q36).

### Q42. What knowledge work does an organization the kit deleted get?

**Design.** 6.4: the kit owns organizations, and W1-API records the kit's status of each (`orgs.kit_status`, contracts Q255). 7.7 "Organization purge" purges an organization the kit deleted; W1-API starts it once the organization's transcript retention has passed since the deletion (modules/core/org-api `src/org-purge.ts`), up to a year later. The design doesn't say what becomes of the organization's knowledge meanwhile.

**Reading.** It waits as it is (`src/org-state.ts`). The organization takes no calls, so nothing keeps its knowledge current, and nothing spends an embedder's money on it:
- nothing is sent to an external index for it (Q37);
- the re-embed after an embeddings switch leaves it out: `knowledge.reembed` doesn't queue it, and a `knowledge.reembed_org` queued before the deletion, or by a write since, answers `org_deleted` and changes nothing;
- the drift job leaves out its steps that would embed, 2 (FAQ and service chunks) and 5 (chunks without the active embedder's vector). Steps 1 (stuck documents), 3 (unanswered questions past the retention, which the deletion doesn't suspend) and 4 (orphaned files) still run, and 6 has nothing to compare (Q38).

Once its purge starts, the drift job leaves the organization out altogether (Q41). Should the kit's status of the organization become `active` again, the next drift run finds the chunks without the active embedder's vector and queues its re-embed (Q34), and the sweep starts its spaces in any external index (Q39). An organization that is only suspended, by the kit or by the operator, is kept current: it may come back.

### Q43. What becomes of a document while the embedder fails?

**Design.** 7.7 "Errors" lists `embedding_unavailable` as retryable: the document fails once its retries are used up. The failure table (13) says of an embeddings provider that is down: "Keyword search alone until switched".

**Reading.** The document becomes `ready`, by keyword. Failing it threw away text already read, though keyword search needs no embedder and FAQs already answer that way until their vector exists (Q21). When a batch fails, the chunks left are saved without a vector, `KEYWORD_ONLY_WARNING` joins the document's `warnings`, and the organization's re-embed is queued in the same transaction. That run retries for about a day, the daily drift job queues it again (Q34), and once every chunk has its vector it takes the warning off and sends `knowledge_document.updated`. `embedding_unavailable` remains for a document that must be confirmed in an active external index, which takes a chunk only with its vector (Q16), and for an embeddings switch in the middle of a document.
