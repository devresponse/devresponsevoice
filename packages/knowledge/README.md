# packages/knowledge

`@devresponse/voice-knowledge` (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): an organization's facts and knowledge base. It is built in several pull requests (docs/briefs/W1-KNOW.md). So far it holds the facts (the weekly hours, closures, services and FAQs, their endpoints, and the KnowledgeService's facts tools), the knowledge base tables, and knowledge documents: created from an upload, processed through the parser with an OCR queue, chunked, embedded and made ready, with their events (7.7 "Lifecycle"). Search, deletion, the outbox and the drift job follow.

| Path | What |
| --- | --- |
| `src/facts.ts` | `FactStore` over `org_facts`: one `hours` row per organization, and closures, services and FAQs in the order added. Every fact is checked with the tools' own schemas before it is stored (`checkedWeekly`, `checkedClosure`, `checkedService`). |
| `src/hours.ts` | Opening hours by the organization's wall clock: `openAt`, `wallClock`, `instantOf` (contracts Q153: an end the clocks repeat is its first pass, one they skip moves later by the jump). |
| `src/service.ts` | `PgKnowledgeService`, the contracts' `KnowledgeService`: getOrgHours, getServices, noteUnansweredQuestion, openingHours, findService. searchKnowledge answers `unavailable` and warm does nothing until the knowledge base arrives. |
| `src/fact-routes.ts`, `src/routes.ts` | `/v1/hours`, `/v1/closures`, `/v1/services`, `/v1/faqs` (10.4 "Facts"). |
| `src/purge.ts` | `PgKnowledgePurge`, the contracts' `KnowledgePurge` for W1-API's organization purge: drops the organization's spaces in external indexes and answers the deletion record's evidence for them (contracts Q257). |
| `src/document-routes.ts` | `/v1/knowledge/documents`: create from an upload (attached, created and queued in one transaction), list with counts per status, read, `…/text`, `…/file` (a signed URL for `UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS`) and `…/reprocess`. |
| `src/documents.ts` | `kb_docs` reads and writes, the API's `KnowledgeDocument` and the events' thin payload (contracts Q37). |
| `src/processing.ts`, `src/jobs.ts` | `knowledge.process` (extraction through `withFailover('document.extraction')`, then chunking, embedding through `withFailover('embeddings', …, { orgId })` and saving) and `knowledge.ocr` (scanned pages, one per parser call). Kills counted per document; final and retryable failures as 7.7 "Errors" says. |
| `src/chunking.ts` | Chunks of at most `CHUNK_MAX_TOKENS`, per page, lines kept whole (QUESTIONS.md Q13, Q14). |
| `src/extraction-file.ts` | The extracted text kept with the document's files, `{prefix}extracted.json` (Q15). |
| `src/generations.ts` | The organization's live index generations; generation 1 starts with its first document (Q8, Q16). |
| `src/tables.ts`, `migrations/` | `org_facts`, `kb_unanswered_questions` and the `kb_*` tables (QUESTIONS.md Q1, Q7 to Q10). |
| `QUESTIONS.md` | What the design left open, and the reading taken; Q6 is what the organization purge must call. |

## Wiring (apps/server)

```ts
import { createKnowledgePurge, createKnowledgeService } from '@devresponse/voice-knowledge';

services.domains.knowledge = createKnowledgeService({ now: services.now, logger: services.logger });
services.domains.knowledgePurge = createKnowledgePurge({
  db: services.db,
  adapters: services.adapters,
  now: services.now,
  logger: services.logger,
});
```

The router (`src/routes.ts`) and the jobs (`src/jobs.ts`) are discovered like every package's. The routes and jobs reach the `uploads`, `events` and `failover` domain services, and the `storage`, `document.extraction` and `embeddings` adapters.

## Tests

`bun test packages/knowledge` and `node toolchain/testing/src/run-node.ts packages/knowledge`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The facts half of the KnowledgeService is tested on the test database; `knowledgeServiceContract` runs whole once search is built.
