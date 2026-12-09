// The knowledge search index (7.6): Postgres live and always the automatic fallback; turbopuffer
// and Kosha as external indexes. Adapters: W1-KNOW (Postgres), W3-TPUF, W3-KOSHA. Postgres holds
// every chunk and vector, so any index can be rebuilt without re-embedding.

/** One organization's space at one generation, tied to the embedding model (7.6). Named `{env}-{org_id}-g{n}`. */
export type IndexSpace = { orgId: string; generation: number; fingerprint: string };

export type IndexedChunk = {
  id: string;
  docId: string;
  text: string;
  vector: number[];
  lang: string;
  kind: 'document' | 'faq' | 'service';
};

export type IndexQuery = {
  text: string;
  /** Absent during a re-embed, when only keyword search can answer (7.6, "Generations"). */
  vector?: number[];
  mode: 'hybrid' | 'keyword';
  topK: number;
  docIds?: string[];
  lang?: string;
  timeoutMs: number;
};

export type IndexHit = { chunkId: string; score: number; matchedBy: Array<'keyword' | 'vector'> };

export interface SearchIndex {
  readonly id: 'postgres' | 'turbopuffer' | 'kosha';
  readonly can: { hybrid: boolean; warm: boolean; rerank: boolean };
  ensureSpace(space: IndexSpace): Promise<void>;
  /** Idempotent by chunk ID. */
  upsert(space: IndexSpace, chunks: IndexedChunk[]): Promise<void>;
  /**
   * Idempotent. A space that was dropped, or never made, takes it and stays empty: a document's
   * deletion removes it from every generation `kb_index_state` lists, retired ones included (Q267).
   */
  remove(space: IndexSpace, by: { chunkIds: string[] } | { docId: string }): Promise<void>;
  /** An organization purge, or a retired generation. */
  dropSpace(space: IndexSpace): Promise<void>;
  /** IDs and scores only; the text is read from Postgres under row-level security (7.6, "Search"). */
  search(space: IndexSpace, query: IndexQuery): Promise<IndexHit[]>;
  /**
   * Chunks in the space, or in one document of it, read consistently: the drift checks (7.6) and the
   * proof that a deleted document is gone (7.7 deletion step 2: "a count of zero with a consistent read").
   * A space that was dropped, or never made, counts 0 (Q267).
   */
  count(space: IndexSpace, filter?: { docId: string }): Promise<number>;
  /** Which of these chunk IDs the space holds, read consistently: the drift checks' sample of IDs (7.6). */
  presentIds(space: IndexSpace, chunkIds: string[]): Promise<string[]>;
  /** Present only where `can.warm`. */
  warm?(space: IndexSpace): Promise<void>;
  /** A read-only API check (13.4: "a search on the active search index's test space"). Throws a VendorError. */
  check(): Promise<void>;
}
