# packages/knowledge

`@devresponse/voice-knowledge` (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): an organization's facts and knowledge base. It is built in several pull requests (docs/briefs/W1-KNOW.md). So far it holds the facts: the weekly hours, closures, services and FAQs, their endpoints, and the KnowledgeService's facts tools.

| Path | What |
| --- | --- |
| `src/facts.ts` | `FactStore` over `org_facts`: one `hours` row per organization, and closures, services and FAQs in the order added. Every fact is checked with the tools' own schemas before it is stored (`checkedWeekly`, `checkedClosure`, `checkedService`). |
| `src/hours.ts` | Opening hours by the organization's wall clock: `openAt`, `wallClock`, `instantOf` (contracts Q153: an end the clocks repeat is its first pass, one they skip moves later by the jump). |
| `src/service.ts` | `PgKnowledgeService`, the contracts' `KnowledgeService`: getOrgHours, getServices, noteUnansweredQuestion, openingHours, findService. searchKnowledge answers `unavailable` and warm does nothing until the knowledge base arrives. |
| `src/fact-routes.ts`, `src/routes.ts` | `/v1/hours`, `/v1/closures`, `/v1/services`, `/v1/faqs` (10.4 "Facts"). |
| `src/tables.ts`, `migrations/` | `org_facts` and `kb_unanswered_questions` (QUESTIONS.md Q1). |
| `src/purge.ts` | `PgKnowledgePurge`, the contracts' `KnowledgePurge` for W1-API's organization purge: drops the organization's spaces in external indexes and answers the deletion record's evidence for them (contracts Q257). |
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

The router (`src/routes.ts`) is discovered like every package's.

## Tests

`bun test packages/knowledge` and `node toolchain/testing/src/run-node.ts packages/knowledge`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The facts half of the KnowledgeService is tested on the test database; `knowledgeServiceContract` runs whole once search is built.
