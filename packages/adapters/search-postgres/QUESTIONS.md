# Questions: Postgres search index

The tables and their readings are packages/knowledge's (QUESTIONS.md Q7 to Q9). This adapter adds:

### Q1. Which text search configuration does a query use?

**Design.** 7.6: full-text search; SCHEMA.md `kb_chunks.tsv`: "by the chunk's language". The query's language isn't known.

**Reading.** The query is parsed with the English, French and simple configurations, ORed together, so an English question finds English stems, a French one French stems, and numbers and names match either way. `lang` in the query filters chunks by their language, exactly.

### Q2. How are keyword and vector results fused?

**Design.** 7.6: "fused by reciprocal rank fusion (RRF) in one SQL query"; no constant given.

**Reading.** Each list (keyword by `ts_rank_cd`, vector by inner product) keeps its top `topK`; a chunk scores the sum of 1 / (60 + rank) over the lists it is in, ties by chunk ID. 60 is RRF's usual constant, and turbopuffer's and Kosha's.

### Q3. Exact vector search, or the HNSW index?

**Design.** 7.6: Postgres searches with "full-text search plus a pgvector HNSW index". `kb_vectors_hnsw` is one index over every organization's vectors (knowledge Q9). The integrator's review of #80: the first query read a CTE twice, so Postgres materialized it and every search was an exact scan that never used the index.

**Measured** (local Postgres 18 with pgvector, 60,000 vectors of 1,024 dimensions across three organizations, 20,000 for the one searched): the first query took 268 ms, near the 300 ms timeout. Reading the keyword and vector lists separately, the vector list as an exact sort over the organization's vectors of the generation, takes 93 to 101 ms. Forced onto the shared HNSW index with `hnsw.iterative_scan = relaxed_order`, it took 38 ms. On these random vectors it found 1 of the exact top 8, because the organization filter is applied after the graph walk. Real embeddings cluster better, but the filter problem stays for an organization that holds a small share of the table.

**Reading.** Exact search, with perfect recall, for an organization's generation of up to 20,000 chunks: about 100 ms, well within `KNOWLEDGE_SEARCH.TIMEOUT_MS`. A typical organization has a few hundred chunks (7.6). The query casts the distance (`(… <#> …)::float8`), so the planner never picks the shared index. An organization past 20,000 chunks is one of 7.6's reasons to make an external index live. The HNSW index stays, because the design names it. It costs writes only, and nothing reads it. Whether to drop it, or to add per-organization partial indexes later, is a design change for Yuri (knowledge Q19).
