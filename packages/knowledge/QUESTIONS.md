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
3. **Objects.** Every key under `orgs/{org_id}/` in every store `adapters('storage')` lists (the documents' folders are `uploadFolder`'s `orgs/{org}/files/{upload}/`), verified by listing nothing back.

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

**Reading.** While Postgres is the active index, the commit that saves the chunks and vectors is the confirmation, so the `indexing` stage ends with that transaction setting `ready`. With an external index live (Wave 3), the outbox (next pull request) confirms first. The chunks of every live generation are written in that transaction: with vectors where the generation holds the current embedder's fingerprint, by keyword only otherwise (Q8), so a document processed during a re-embed is searchable in both. An organization's first document creates its generation 1 (`kb_index_state`, adapter `postgres`, active).

### Q17. What do `…/text` and `…/file` answer while a document is being deleted, or before its text exists?

**Design.** 7.7: "calls stop using the document at that commit"; a document is gone (404) once its purge is verified. Nothing is said for the text and file routes in between.

**Reading.** 404 from the commit that accepts the deletion, as the files are on their way out (the document itself still reads as `deleting`). `…/text` answers 409 `conflict` until extraction has saved the text. Reprocess is accepted only for a `failed` document whose error is retryable, and keeps the saved extraction and the kill count.

### Q18. What happens when the job's last attempt dies without settling the document?

**Design.** 7.7: once automatic retries are used up the document is `failed` and reprocess tries again.

**Reading.** A failure the run sees settles the document: a final code fails it at once; a retryable one is kept as its last error while the job retries, and fails it on the job's last attempt (`attempt > retry.limit`). An attempt that the runner kills outright (its timeout, a crash) can't settle anything, and after the last one the document would stay `processing`. The drift job (a later pull request) fails documents left `processing` past the longest processing time with `processing_timeout`, retryable.

### Q19. Who rebuilds the HNSW index after a large purge?

**Design.** 7.7: "A large purge rebuilds the HNSW index with `REINDEX INDEX CONCURRENTLY` before vacuum". `KnowledgePurge.afterPurge` is where W1-KNOW would do it (contracts Q257).

**Reading.** Nothing to rebuild for now. Searches never read `kb_vectors_hnsw` (search-postgres Q3), so its state after a purge doesn't touch search quality. The service roles also can't `REINDEX` an index they don't own, and `REINDEX … CONCURRENTLY` can't run inside the transaction every query runs in. `afterPurge` logs the rows deleted and returns, and autovacuum, tightened on `kb_chunks` and `kb_vectors`, reclaims the space. For Yuri: drop the HNSW index, since exact search is the plan up to 20,000 chunks per organization, or keep it for a future large-organization path. If it stays and should be rebuilt, that is an operator step in the runbook, run as the database owner.

### Q20. What does a search do while the question's embedding fails or is slow?

**Design.** 7.6 "Search" embeds the question, "cached 10 minutes per organization and text", and gives the index 300 ms; it says nothing of the embedding's own time or failure. The OpenAI adapter waits up to 30 s, sized for documents' batches. 20.5 W1-KNOW: keyword-only search works while embeddings are switched.

**Reading.** A search waits at most `QUERY_EMBEDDING_WAIT_MS` (1,000 ms, this package's own number, to tune on real calls) for the embedding. Past it, or when the embedding fails, every space is searched by keyword alone, as during a re-embed, rather than refused. A late embedding carries on and fills the cache, so the same question asked again gets the hybrid search. The wait counts toward no breaker; only the embedder's own failures do, inside failover. The question isn't embedded at all while no space holds the active embedder's vectors (a re-embed after a switch). The cache keeps at most `QUERY_EMBEDDING_CACHE_MAX` (1,000) questions per process, the oldest going first, each for the model that made it.

### Q21. What are the chunks of FAQs and services, and when are they written?

**Design.** 7.6 searches "documents, FAQs and services", and the tool's passages have kinds `faq` and `service` (contracts ToolPassage); Q7 put their chunks in `kb_chunks`. Nothing says what their text is, or when it is written.

**Reading.** One chunk per FAQ or service, rewritten in the transaction of every create and change through `/v1/faqs` and `/v1/services`: a FAQ is its question with its answer on the next line; a service is its name, description, duration and price, a sentence each ("Haircut. A wash, cut and style. 45 minutes. Price: 40.00 CAD."). The new chunk joins every live generation at once by keyword, so a change is searchable from its commit and the old text never again. The `knowledge.embed_fact` job (stately per fact, retried 5 times) adds its vector where the generation holds the embedder's model, and an organization's first chunk starts its generation 1. Deleting the fact deletes its chunk. Hours and closures have no chunk: getOrgHours gives them. FAQs and services saved before this pull request get their chunk at their next change, or from the drift job (a later pull request). With an external index (Wave 3), a fact's chunk goes through the outbox like a document's, removed by `docId` = the fact's ID (Q7).

### Q22. Who answers when Postgres is the active index and fails, or when the active index has no space of the organization?

**Design.** 7.6 "Failover": "An external search that fails or passes its timeout is answered by Postgres instead". The contract: searchKnowledge "refuses with `unavailable` when neither the index nor Postgres answered in time".

**Reading.** With Postgres active, a failed or late search is refused as `unavailable` at once, never asked of Postgres a second time. An external index that holds no space of the organization yet (still filling from the outbox) is passed over for Postgres, which holds everything, and that is no failure. Postgres as the fallback gets its own `KNOWLEDGE_SEARCH.TIMEOUT_MS`, so a search waits at most twice that after the embedding. An organization with no active space anywhere (nothing indexed yet) gets no passages without any index being asked. `warm` holds the call's start at most `KNOWLEDGE_SEARCH.TIMEOUT_MS`; a slower warm-up carries on alone and counts only if it fails.

### Q23. What does `POST /v1/knowledge/search` answer?

**Design.** 10.4 "Knowledge" lists the route. The catalog calls it "Search the organization's documents as the agent does", takes a `query` and a `limit` of 1 to 50, and answers results of `{ document_id, chunk_id, text, page, score }`.

**Reading.** The agent's own search: the same embedding, active index, timeout and Postgres fallback, asking the index for `limit` chunks (`KNOWLEDGE_SEARCH.TOP_K` without one), answered best first with the index's score, untrimmed. Only document chunks: a result names its document, so FAQs and services, which the agent also gets, are left out here, as are documents that aren't `ready`. Neither index answering is 503 `unavailable`. The question's embedding is cached for that request only: the cache belongs to the service the tools use.
