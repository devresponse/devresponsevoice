# packages/knowledge

`@devresponse/voice-knowledge` (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): an organization's facts and knowledge base. It is built in several pull requests (docs/briefs/W1-KNOW.md). So far it holds the facts (the weekly hours, closures, services and FAQs, their endpoints, and the KnowledgeService's facts tools), the knowledge base tables, knowledge documents (created from an upload, processed through the parser with an OCR queue, chunked, embedded and made ready, with their events, 7.7 "Lifecycle"), search: searchKnowledge over the active index with its timeout and Postgres fallback, the call's warm-up, and the chunks of FAQs and services (7.6), the verified deletion of a document with its evidence (7.7 "Deletion"), the daily drift job's upkeep: stuck documents, missing FAQ and service chunks, unanswered questions past their retention, orphaned files and chunks without the active embedder's vector (7.6 "Drift", 7.7 "Orphans"), and the re-embed into a new index generation after an embeddings switch (7.6 "Generations"). The outbox for external indexes and the operator's search index routes follow.

| Path | What |
| --- | --- |
| `src/facts.ts` | `FactStore` over `org_facts`: one `hours` row per organization, and closures, services and FAQs in the order added. Every fact is checked with the tools' own schemas before it is stored (`checkedWeekly`, `checkedClosure`, `checkedService`). |
| `src/hours.ts` | The organization's wall clock (`wallClock`, over the contracts' `wallClockMs`) and the order getOrgHours lists the hours and closures in. Whether it is open is the contracts' `referenceOpenAt` (Q153, Q263), which call setup and mayCall apply too. |
| `src/service.ts` | `PgKnowledgeService`, the contracts' `KnowledgeService`: getOrgHours, getServices, searchKnowledge, noteUnansweredQuestion, warm, openingHours, findService. |
| `src/search.ts` | searchKnowledge's search and warm-up (7.6 "Search", "Failover", "Cold spaces"): the question's embedding, cached per organization and text; the active index through `withFailover('search.index')` within `KNOWLEDGE_SEARCH.TIMEOUT_MS`; Postgres when it fails or is late; chunks read back under row-level security, `ready` documents only; trimmed to `SEARCH_KNOWLEDGE_MAX_TOKENS` (contracts Q151). By keyword alone while the spaces hold another model's vectors, or the embedding fails or is late (QUESTIONS.md Q20, Q22). |
| `src/fact-chunks.ts` | The one chunk of each FAQ and service, rewritten with every change through the facts endpoints, and its vector from the `knowledge.embed_fact` job (QUESTIONS.md Q21). |
| `src/fact-routes.ts`, `src/routes.ts` | `/v1/hours`, `/v1/closures`, `/v1/services`, `/v1/faqs` (10.4 "Facts"). |
| `src/purge.ts` | `PgKnowledgePurge`, the contracts' `KnowledgePurge` for W1-API's organization purge: drops the organization's spaces in external indexes and answers the deletion record's evidence for them (contracts Q257). |
| `src/document-routes.ts` | `/v1/knowledge/documents`: create from an upload (attached, created and queued in one transaction), list with counts per status, read, `…/text`, `…/file` (a signed URL for `UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS`) and `…/reprocess`; and `POST /v1/knowledge/search`, the agent's search answered as document chunks with pages and scores (QUESTIONS.md Q23). |
| `src/deletion.ts`, `src/deletion-routes.ts` | `DELETE /v1/knowledge/documents/{id}` (step 1 in one transaction: `deleting`, the upload released, outbox removals, the `deletions` row logged before the commit, the job queued) and `GET /v1/deletions/{id}`; steps 2 to 5 (each external index checked by a count of zero, vectors and chunks in batches counted first, the file prefix in every storage adapter until a listing finds nothing, then `verified`, a tombstone and `knowledge_document.deleted`), each store's counts summed over attempts and every change logged (QUESTIONS.md Q24 to Q29). |
| `src/drift.ts` | The daily drift job's work for one organization: documents unchanged for a day while `queued` or `processing` fail as `processing_timeout` (QUESTIONS.md Q30); FAQs and services without a chunk get theirs (Q21); unanswered questions past the transcript retention go (Q31); objects in `orgs/{org}/files/` that no live upload or document owns are deleted from every store once older than `ORPHAN_AFTER_MS` (Q32). |
| `src/documents.ts` | `kb_docs` reads and writes, the API's `KnowledgeDocument` and the events' thin payload (contracts Q37). |
| `src/processing.ts`, `src/jobs.ts` | `knowledge.process` (extraction through `withFailover('document.extraction')`, then chunking, embedding through `withFailover('embeddings', …, { orgId })` and saving) and `knowledge.ocr` (scanned pages, one per parser call). Kills counted per document; final and retryable failures as 7.7 "Errors" says. `knowledge.embed_fact` embeds a FAQ's or service's chunk. `knowledge.delete_document` runs a deletion's steps 2 to 5, `knowledge.recheck_deletion` runs them again after the longest processing time, and `knowledge.deletion_sweep` (hourly, at 23 minutes past) queues every running deletion again. `knowledge.drift` (daily at 04:13 UTC) queues `knowledge.drift_org` for every organization. |
| `src/chunking.ts` | Chunks of at most `CHUNK_MAX_TOKENS`, per page, lines kept whole (QUESTIONS.md Q13, Q14). |
| `src/extraction-file.ts` | The extracted text kept with the document's files, `{prefix}extracted.json` (Q15). |
| `src/generations.ts` | The organization's live index generations; generation 1 starts with its first document (Q8, Q16). |
| `src/reembed.ts` | The re-embed (QUESTIONS.md Q33 to Q35): after an embeddings switch, generation n+1 is filled with the new embedder's vectors while n answers by keyword only; the organization flips once every chunk has its vector, and n is retired and its vectors deleted. The same run mends chunks that lack the active embedder's vector. `knowledge.reembed` queues `knowledge.reembed_org` for every organization with knowledge. |
| `src/vectors.ts` | A vector's check and pgvector's text form. |
| `src/tables.ts`, `migrations/` | `org_facts`, `kb_unanswered_questions` and the `kb_*` tables (QUESTIONS.md Q1, Q7 to Q10). |
| `QUESTIONS.md` | What the design left open, and the reading taken; Q6 is what the organization purge must call. |

## Wiring (apps/server)

```ts
import { createKnowledgePurge, createKnowledgeService, embeddingsSwitchEffect } from '@devresponse/voice-knowledge';

// W1-FAIL's switch effects (packages/failover QUESTIONS.md Q14): an embeddings switch queues the re-embed.
const failover = createFailoverServices({ /* … */ effects: { embeddings: embeddingsSwitchEffect(send) } });

// The clock, the logger, the adapter lookup and `domains` (searchKnowledge reads `failover` there).
services.domains.knowledge = createKnowledgeService(services);
services.domains.knowledgePurge = createKnowledgePurge({
  db: services.db,
  adapters: services.adapters,
  now: services.now,
  logger: services.logger,
});
```

`send` is the server's `JobSender`, which may reach the jobs before they start: the effect only sends `knowledge.reembed`, to start `REEMBED_AFTER_SWITCH_MS` after the switch. The router (`src/routes.ts`) and the jobs (`src/jobs.ts`) are discovered like every package's. The routes and jobs reach the `uploads`, `events`, `failover` and `deletionLog` domain services, and the `storage`, `document.extraction` and `embeddings` adapters; a deletion also reaches each external `search.index` adapter that holds a space of the organization, by name. searchKnowledge and warm reach `failover`, and the `embeddings` and `search.index` adapters, Postgres's (`postgres`) by name as the fallback. Given only `{ now, logger }`, the service answers every search `unavailable` and warms nothing.

## Tests

`bun test packages/knowledge` and `node toolchain/testing/src/run-node.ts packages/knowledge`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). `test/search.test.ts` runs `knowledgeServiceContract` whole, every optional feature included, on the test database with the contracts' `FakeSearchIndex` as the active index and as Postgres's stand-in; the Postgres adapter itself passes `searchIndexContract` in `packages/adapters/search-postgres`. `test/deletion.test.ts` runs section 16's deletion tests: nothing left in the index, the database or either store, with each store in the record; a crash part way resumed; a stale index write caught; the sweep, a restore's replay included. `test/drift.test.ts` covers the drift job's steps and keeps each organization's run to its own rows and objects. `test/reembed.test.ts` switches the embeddings and follows the re-embed: keyword answers from the old generation while the new one fills, a failed run resumed, the flip and the old vectors deleted, a switch back and a second switch mid-run, a FAQ written meanwhile, the drift job's mend, and the progress events at most every 3 seconds.
