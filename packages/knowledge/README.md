# packages/knowledge

`@devresponse/voice-knowledge` (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): an organization's facts and knowledge base. It is built in several pull requests (docs/briefs/W1-KNOW.md). So far it holds the facts (the weekly hours, closures, services and FAQs, their endpoints, and the KnowledgeService's facts tools), the knowledge base tables, knowledge documents (created from an upload, processed through the parser with an OCR queue, chunked, embedded and made ready, with their events, 7.7 "Lifecycle"), and search: searchKnowledge over the active index with its timeout and Postgres fallback, the call's warm-up, and the chunks of FAQs and services (7.6). Deletion, the outbox and the drift job follow.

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
| `src/documents.ts` | `kb_docs` reads and writes, the API's `KnowledgeDocument` and the events' thin payload (contracts Q37). |
| `src/processing.ts`, `src/jobs.ts` | `knowledge.process` (extraction through `withFailover('document.extraction')`, then chunking, embedding through `withFailover('embeddings', …, { orgId })` and saving) and `knowledge.ocr` (scanned pages, one per parser call). Kills counted per document; final and retryable failures as 7.7 "Errors" says. `knowledge.embed_fact` embeds a FAQ's or service's chunk. |
| `src/chunking.ts` | Chunks of at most `CHUNK_MAX_TOKENS`, per page, lines kept whole (QUESTIONS.md Q13, Q14). |
| `src/extraction-file.ts` | The extracted text kept with the document's files, `{prefix}extracted.json` (Q15). |
| `src/generations.ts` | The organization's live index generations; generation 1 starts with its first document (Q8, Q16). |
| `src/tables.ts`, `migrations/` | `org_facts`, `kb_unanswered_questions` and the `kb_*` tables (QUESTIONS.md Q1, Q7 to Q10). |
| `QUESTIONS.md` | What the design left open, and the reading taken; Q6 is what the organization purge must call. |

## Wiring (apps/server)

```ts
import { createKnowledgePurge, createKnowledgeService } from '@devresponse/voice-knowledge';

// The clock, the logger, the adapter lookup and `domains` (searchKnowledge reads `failover` there).
services.domains.knowledge = createKnowledgeService(services);
services.domains.knowledgePurge = createKnowledgePurge({
  db: services.db,
  adapters: services.adapters,
  now: services.now,
  logger: services.logger,
});
```

The router (`src/routes.ts`) and the jobs (`src/jobs.ts`) are discovered like every package's. The routes and jobs reach the `uploads`, `events` and `failover` domain services, and the `storage`, `document.extraction` and `embeddings` adapters. searchKnowledge and warm reach `failover`, and the `embeddings` and `search.index` adapters, Postgres's (`postgres`) by name as the fallback. Given only `{ now, logger }`, the service answers every search `unavailable` and warms nothing.

## Tests

`bun test packages/knowledge` and `node toolchain/testing/src/run-node.ts packages/knowledge`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). `test/search.test.ts` runs `knowledgeServiceContract` whole, every optional feature included, on the test database with the contracts' `FakeSearchIndex` as the active index and as Postgres's stand-in; the Postgres adapter itself passes `searchIndexContract` in `packages/adapters/search-postgres`.
