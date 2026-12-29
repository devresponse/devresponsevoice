// The Postgres knowledge search index (design 7.6 `postgres`; 10.6 SearchIndex): full-text search on
// `knowledge.chunks.tsv` and pgvector on `knowledge.vectors.embedding`, in Voice's own database, fused by
// reciprocal rank fusion (RRF) in one SQL query. Live, and always the automatic fallback.
//
// It searches the source tables directly, so it "needs no writes" (7.6 "Writes"): `upsert`, `remove`
// and `dropSpace` only check the space, and W1-KNOW's own writes to `knowledge.chunks` and `knowledge.vectors` are
// what it finds. A chunk is in a space (an organization at one generation) exactly when it has a
// `knowledge.vectors` row for that generation; the row's embedding is null while the chunk is there by
// keyword only, during a re-embed (modules/knowledge/service QUESTIONS.md Q8).
//
// Every query runs in its own transaction as the space's organization (`withOrg`), as the knowledge
// module whose tables these are (`inModule(tx, 'knowledge')`), so forced row-level security drops
// anything another organization owns, whatever IDs a query names (7.6 "Tenancy"). A search past its `timeoutMs` is cancelled by the database (`statement_timeout`) and
// fails as a VendorError of kind `timeout`, which counts toward the breaker (7.3).

import {
  type IndexedChunk,
  type IndexHit,
  type IndexQuery,
  type IndexSpace,
  type SearchIndex,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { inModule, type ModuleTransaction, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';

/** The adapter's ID in `ops.vendor_bindings` (7.1). */
export const POSTGRES_SEARCH_INDEX_ID = 'postgres';

/** The module whose tables the index reads, and whose role it runs as. */
const KNOWLEDGE = 'knowledge';

/** RRF's constant: each list adds 1 / (k + rank), rank from 1 (Cormack et al.; turbopuffer and Kosha use 60 too). */
export const RRF_K = 60;

/** What `createPostgresSearchIndex` takes: the database handle the server wires (AGENTS.md "Services"). */
export interface PostgresSearchIndexOptions {
  db: Kysely<VoiceDatabase>;
}

/** Postgres error classes that mean our own query was wrong, not that the database failed. */
const OUR_MISTAKE = /^(22|42)/;
/** `query_canceled`: the statement timeout fired, or the query waited on a lock past it. */
const QUERY_CANCELED = '57014';

export class PostgresSearchIndex implements SearchIndex {
  readonly id = 'postgres' as const;
  /** Hybrid by RRF; nothing to warm, since the data is next to the search; no reranker (7.6). */
  readonly can = { hybrid: true, warm: false, rerank: false } as const;
  readonly #db: Kysely<VoiceDatabase>;

  constructor(options: PostgresSearchIndexOptions) {
    this.#db = options.db;
  }

  async ensureSpace(space: IndexSpace): Promise<void> {
    checkSpace(space);
  }

  /** Nothing to send: the chunks are already in `knowledge.chunks` and `knowledge.vectors` (7.6 "Writes"). */
  async upsert(space: IndexSpace, _chunks: IndexedChunk[]): Promise<void> {
    checkSpace(space);
  }

  async remove(space: IndexSpace, _by: { chunkIds: string[] } | { docId: string }): Promise<void> {
    checkSpace(space);
  }

  async dropSpace(space: IndexSpace): Promise<void> {
    checkSpace(space);
  }

  async search(space: IndexSpace, query: IndexQuery): Promise<IndexHit[]> {
    checkSpace(space);
    const useVector = query.mode === 'hybrid' && query.vector !== undefined;
    const vector = useVector && query.vector !== undefined ? vectorText(query.vector) : null;
    const docIds = query.docIds ?? null;
    const lang = query.lang ?? null;
    const topK = Math.max(0, Math.floor(query.topK));
    if (topK === 0) return [];
    return this.#run(space.orgId, async (tx) => {
      await sql`select set_config('statement_timeout', ${String(Math.max(1, Math.ceil(query.timeoutMs)))}, true)`.execute(
        tx,
      );
      const rows = await sql<{ chunk_id: string; score: number; by_keyword: boolean; by_vector: boolean }>`
        WITH every AS (
          SELECT websearch_to_tsquery('english', ${query.text})
            || websearch_to_tsquery('french', ${query.text})
            || websearch_to_tsquery('simple', ${query.text}) AS query
        ),
        -- By keyword alone, any of the question's words finds a chunk, or a question asked in a whole
        -- sentence finds nothing (QUESTIONS.md Q4). A chunk that holds every word still comes first.
        q AS (
          SELECT every.query AS every,
            CASE WHEN ${vector}::vector IS NOT NULL THEN every.query ELSE
              replace(plainto_tsquery('english', ${query.text})::text, '&', '|')::tsquery
              || replace(plainto_tsquery('french', ${query.text})::text, '&', '|')::tsquery
              || replace(plainto_tsquery('simple', ${query.text})::text, '&', '|')::tsquery
            END AS query
          FROM every
        ),
        kw AS (
          SELECT c.id,
            row_number() OVER (ORDER BY (c.tsv @@ q.every) DESC, ts_rank_cd(c.tsv, q.query) DESC, c.id) AS r
          FROM knowledge.vectors v
          JOIN knowledge.chunks c ON c.org_id = v.org_id AND c.id = v.chunk_id
          CROSS JOIN q
          WHERE v.org_id = ${space.orgId}
            AND v.generation = ${space.generation}
            AND c.tsv @@ q.query
            AND (${docIds}::text[] IS NULL OR coalesce(c.doc_id, c.fact_id) = ANY(${docIds}::text[]))
            AND (${lang}::text IS NULL OR c.language = ${lang}::text)
          ORDER BY r
          LIMIT ${topK}
        ),
        -- Exact nearest neighbours over the organization's vectors of this generation (QUESTIONS.md Q3):
        -- the cast keeps the planner off the shared HNSW index, whose filtered scans lose recall.
        vec AS (
          SELECT v.chunk_id AS id,
            row_number() OVER (ORDER BY (v.embedding <#> ${vector}::vector)::float8, v.chunk_id) AS r
          FROM knowledge.vectors v
          WHERE ${vector}::vector IS NOT NULL
            AND v.org_id = ${space.orgId}
            AND v.generation = ${space.generation}
            AND v.embedding IS NOT NULL
            AND (
              (${docIds}::text[] IS NULL AND ${lang}::text IS NULL)
              OR EXISTS (
                SELECT 1 FROM knowledge.chunks c
                WHERE c.org_id = v.org_id AND c.id = v.chunk_id
                  AND (${docIds}::text[] IS NULL OR coalesce(c.doc_id, c.fact_id) = ANY(${docIds}::text[]))
                  AND (${lang}::text IS NULL OR c.language = ${lang}::text)
              )
            )
          ORDER BY r
          LIMIT ${topK}
        )
        SELECT coalesce(kw.id, vec.id) AS chunk_id,
          (coalesce(1.0 / (${RRF_K} + kw.r), 0) + coalesce(1.0 / (${RRF_K} + vec.r), 0))::float8 AS score,
          kw.id IS NOT NULL AS by_keyword,
          vec.id IS NOT NULL AS by_vector
        FROM kw FULL JOIN vec ON kw.id = vec.id
        ORDER BY score DESC, chunk_id
        LIMIT ${topK}
      `.execute(tx);
      return rows.rows.map((row) => {
        const matchedBy: Array<'keyword' | 'vector'> = [];
        if (row.by_keyword) matchedBy.push('keyword');
        if (row.by_vector) matchedBy.push('vector');
        return { chunkId: row.chunk_id, score: Number(row.score), matchedBy };
      });
    });
  }

  async count(space: IndexSpace, filter?: { docId: string }): Promise<number> {
    checkSpace(space);
    const docId = filter?.docId ?? null;
    return this.#run(space.orgId, async (tx) => {
      const result = await sql<{ n: string }>`
        SELECT count(*) AS n
        FROM knowledge.vectors v
        JOIN knowledge.chunks c ON c.org_id = v.org_id AND c.id = v.chunk_id
        WHERE v.org_id = ${space.orgId}
          AND v.generation = ${space.generation}
          AND (${docId}::text IS NULL OR coalesce(c.doc_id, c.fact_id) = ${docId}::text)
      `.execute(tx);
      return Number(result.rows[0]?.n ?? 0);
    });
  }

  async presentIds(space: IndexSpace, chunkIds: string[]): Promise<string[]> {
    checkSpace(space);
    if (chunkIds.length === 0) return [];
    return this.#run(space.orgId, async (tx) => {
      const result = await sql<{ chunk_id: string }>`
        SELECT v.chunk_id
        FROM knowledge.vectors v
        WHERE v.org_id = ${space.orgId}
          AND v.generation = ${space.generation}
          AND v.chunk_id = ANY(${chunkIds}::text[])
      `.execute(tx);
      return result.rows.map((row) => row.chunk_id);
    });
  }

  /** A read-only query on the search tables, as the platform (13.4). */
  async check(): Promise<void> {
    try {
      await withPlatform(this.#db, (tx) =>
        inModule(tx, KNOWLEDGE, async (trx) => {
          await sql`select set_config('statement_timeout', '5000', true)`.execute(trx);
          await sql`SELECT 1 FROM knowledge.vectors LIMIT 1`.execute(trx);
        }),
      );
    } catch (error) {
      throw vendorErrorOf(error);
    }
  }

  /** One read-only transaction as the organization; database failures become VendorErrors. */
  async #run<T>(orgId: string, work: (tx: ModuleTransaction<'knowledge'>) => Promise<T>): Promise<T> {
    try {
      return await withOrg(this.#db, orgId, (tx) => inModule(tx, KNOWLEDGE, work));
    } catch (error) {
      throw vendorErrorOf(error);
    }
  }
}

/** The Postgres SearchIndex (AGENTS.md "Services": the server wires it as `search.index`'s `postgres`). */
export function createPostgresSearchIndex(options: PostgresSearchIndexOptions): PostgresSearchIndex {
  return new PostgresSearchIndex(options);
}

/** A space names an organization and a generation from 1; tenancy never relies on a filter (7.6). */
function checkSpace(space: IndexSpace): void {
  if (typeof space.orgId !== 'string' || space.orgId.trim() === '') {
    throw new VendorError({
      kind: 'invalid_request',
      adapter: POSTGRES_SEARCH_INDEX_ID,
      message: 'A search space names its organization.',
    });
  }
  if (!Number.isInteger(space.generation) || space.generation < 1) {
    throw new VendorError({
      kind: 'invalid_request',
      adapter: POSTGRES_SEARCH_INDEX_ID,
      message: 'A search space names a generation from 1.',
    });
  }
}

/** pgvector's text form of a vector. */
export function vectorText(vector: readonly number[]): string {
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      throw new VendorError({
        kind: 'invalid_request',
        adapter: POSTGRES_SEARCH_INDEX_ID,
        message: 'A vector holds only finite numbers.',
      });
    }
  }
  return `[${vector.join(',')}]`;
}

function vendorErrorOf(error: unknown): VendorError {
  if (error instanceof VendorError) return error;
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  let kind: VendorFailureKind = 'unavailable';
  if (code === QUERY_CANCELED) kind = 'timeout';
  else if (typeof code === 'string' && OUR_MISTAKE.test(code)) kind = 'invalid_request';
  else if (error instanceof TypeError) kind = 'invalid_request';
  return new VendorError({
    kind,
    adapter: POSTGRES_SEARCH_INDEX_ID,
    message:
      kind === 'timeout' ? 'The Postgres search passed its timeout.' : 'The Postgres search index failed to answer.',
    cause: error,
  });
}
