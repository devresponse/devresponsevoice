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

### Q19. Who rebuilds the HNSW index after a large purge?

**Design.** 7.7: "A large purge rebuilds the HNSW index with `REINDEX INDEX CONCURRENTLY` before vacuum". `KnowledgePurge.afterPurge` is where W1-KNOW would do it (contracts Q257).

**Reading.** Nothing to rebuild for now. Searches never read `kb_vectors_hnsw` (search-postgres Q3), so its state after a purge doesn't touch search quality. The service roles also can't `REINDEX` an index they don't own, and `REINDEX … CONCURRENTLY` can't run inside the transaction every query runs in. `afterPurge` logs the rows deleted and returns, and autovacuum, tightened on `kb_chunks` and `kb_vectors`, reclaims the space. For Yuri: drop the HNSW index, since exact search is the plan up to 20,000 chunks per organization, or keep it for a future large-organization path. If it stays and should be rebuilt, that is an operator step in the runbook, run as the database owner.
