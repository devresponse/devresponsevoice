# Questions: Postgres search index

The tables and their readings are packages/knowledge's (QUESTIONS.md Q7 to Q9). This adapter adds:

### Q1. Which text search configuration does a query use?

**Design.** 7.6: full-text search; SCHEMA.md `kb_chunks.tsv`: "by the chunk's language". The query's language isn't known.

**Reading.** The query is parsed with the English, French and simple configurations, ORed together, so an English question finds English stems, a French one French stems, and numbers and names match either way. `lang` in the query filters chunks by their language, exactly.

### Q2. How are keyword and vector results fused?

**Design.** 7.6: "fused by reciprocal rank fusion (RRF) in one SQL query"; no constant given.

**Reading.** Each list (keyword by `ts_rank_cd`, vector by inner product) keeps its top `topK`; a chunk scores the sum of 1 / (60 + rank) over the lists it is in, ties by chunk ID. 60 is RRF's usual constant, and turbopuffer's and Kosha's.
