# Runbook: Postgres search index

## Searches time out (`VendorError` timeout from `postgres`)

The search passed its 300 ms (`KNOWLEDGE_SEARCH.TIMEOUT_MS`). The agent then hears that search isn't answering and offers to take a message. Check, in order: a long lock on `knowledge.vectors` or `knowledge.chunks` (a large purge or a `REINDEX`), the database's CPU, and the HNSW index's size against the database's memory (7.6 "When to make an external index live"). Search p95 past 150 ms is the signal to prepare turbopuffer.

## The HNSW index after a large purge

A purge of many vectors leaves the HNSW index bloated. Rebuild it without blocking searches: `REINDEX INDEX CONCURRENTLY knowledge.vectors_hnsw;`, then `VACUUM (ANALYZE) knowledge.vectors;` (7.7 "Postgres").
