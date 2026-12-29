# packages/adapters/search-postgres

`@devresponse/voice-adapter-search-postgres` (W1-KNOW; design 7.6, 10.6): the `postgres` SearchIndex. Live, and always the automatic fallback of `search.index`.

It searches the knowledge tables W1-KNOW writes (`knowledge.chunks`, `knowledge.vectors`; modules/knowledge/service) in Voice's own Postgres: full-text on `knowledge.chunks.tsv` (English or French stemming by the chunk's language) and pgvector inner product on `knowledge.vectors.embedding` (vectors are unit length, contracts Q82), fused by reciprocal rank fusion (k = 60) in one SQL query. A chunk is in a space, an organization at one generation, exactly when it has a `knowledge.vectors` row for that generation; a row with a null embedding is there by keyword only (modules/knowledge/service QUESTIONS.md Q8).

- **No writes.** `upsert`, `remove` and `dropSpace` check the space and do nothing else: the source tables are the index (7.6 "Writes").
- **Tenancy.** Every query runs in its own transaction as the space's organization (`withOrg`), so row-level security drops any ID another organization owns. A space without an organization is refused.
- **Timeouts.** A search sets `statement_timeout` to its `timeoutMs`; a cancelled query is a VendorError `timeout`. Our own query errors (classes 22 and 42) are `invalid_request`; anything else is `unavailable`.
- **Capabilities.** `{ hybrid: true, warm: false, rerank: false }`: nothing to warm next to the data.

## Wiring (apps/server)

```ts
import { createPostgresSearchIndex } from '@devresponse/voice-adapter-search-postgres';

const postgresIndex = createPostgresSearchIndex({ db: services.db }); // registered as search.index → postgres
```

## Tests

`bun test packages/adapters/search-postgres` and `node toolchain/testing/src/run-node.ts packages/adapters/search-postgres`, with `DATABASE_URL` (packages/db README, "Testing"). `searchIndexContract` runs on the test database: the driver writes `knowledge.chunks` and `knowledge.vectors` (contracts Q92) and slows searches by holding a lock on `knowledge.vectors` in a transaction of its own. The `failures` feature is skipped: our own database can't be made to answer as a vendor's quota or auth refusal.
