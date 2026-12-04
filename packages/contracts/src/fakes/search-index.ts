// An in-memory SearchIndex (10.6; the knowledge search index, 7.6): keyword, vector and hybrid
// search over isolated spaces. Like every vendor fake it is provisional until phase 0's recorded
// traffic replaces it (20.1 row 1).

import { EMBEDDING_DIMENSIONS } from '../constants.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';
import type { IndexedChunk, IndexHit, IndexQuery, IndexSpace, SearchIndex } from '../vendors/search-index.ts';

type IndexMethod = Exclude<keyof SearchIndex, 'id' | 'can'>;
type Capabilities = SearchIndex['can'];
type RemoveBy = Parameters<SearchIndex['remove']>[1];

/**
 * Each adapter's capabilities (7.6). Every index does hybrid search; the two external ones keep
 * spaces on object storage, so they can be warmed ("Cold spaces"); server-side reranking is a
 * later option ("Ranking quality"), off everywhere.
 */
const CAPABILITIES: Readonly<Record<SearchIndex['id'], Capabilities>> = {
  postgres: { hybrid: true, warm: false, rerank: false },
  turbopuffer: { hybrid: true, warm: true, rerank: false },
  kosha: { hybrid: true, warm: true, rerank: false },
};

/** Reciprocal rank fusion's usual constant: a hit's fused score is the sum of 1 / (60 + rank). */
const RRF_K = 60;
const CHUNK_KINDS: ReadonlySet<string> = new Set(['document', 'faq', 'service']);
const WORD = /[\p{L}\p{N}]+/gu;

export interface FakeSearchIndexOptions {
  /** Default `postgres`. */
  id?: SearchIndex['id'];
  /** Overrides the capabilities that come with the ID. */
  can?: Partial<Capabilities>;
}

type StoredChunk = { chunk: IndexedChunk; words: ReadonlySet<string> };
type StoredSpace = { space: IndexSpace; chunks: Map<string, StoredChunk> };
type Ranked = { chunk: IndexedChunk; score: number };

/**
 * Spaces are isolated by organization, generation and fingerprint: a search never sees another
 * space's chunks (7.6, "Tenancy"). A space must be ensured before an upsert (`not_found` otherwise);
 * a missing space searches as empty, counts 0, holds no IDs, and ignores remove and dropSpace.
 *
 * Every read is consistent (Q14): `count`, `presentIds` and `search` see each write and removal at
 * once. `count` with `{ docId }` counts that document's chunks; `presentIds` returns the asked IDs the
 * space holds, each once, in the order asked. A document filter with an empty ID is refused as
 * `invalid_request`, so a bug can't count zero and pass for a verified deletion (7.7 step 2).
 *
 * Keyword search scores the share of the query's distinct words (lower-cased NFKC letters and
 * digits) that a chunk contains; vector search scores cosine similarity. Each keeps its best `topK`,
 * and hybrid search fuses the two lists by reciprocal rank fusion; `matchedBy` names the lists a hit
 * came from. Keyword mode, a query without a vector, and an index without `can.hybrid` search by
 * keyword alone. Ties go to the lower chunk ID. Vectors have EMBEDDING_DIMENSIONS finite numbers;
 * anything malformed is refused as `invalid_request`, and so is a space without an organization.
 *
 * `warm` exists only where `can.warm`. `check` reads nothing and changes nothing (13.4); it fails only
 * as planned.
 *
 * Test controls: `setSearchLatency`, `searches`, `warmed`, `chunksIn`, `spaces`, `checkCount`,
 * `failNext`, `failAlways`, `recover`.
 */
export class FakeSearchIndex implements SearchIndex {
  readonly id: SearchIndex['id'];
  readonly can: Capabilities;
  /** Present only where `can.warm` (10.6). */
  declare readonly warm?: (space: IndexSpace) => Promise<void>;
  readonly #spaces = new Map<string, StoredSpace>();
  readonly #searches: Array<{ space: IndexSpace; query: IndexQuery }> = [];
  readonly #warmed: IndexSpace[] = [];
  readonly #failures = new FailurePlan<IndexMethod>();
  #latencyMs = 0;
  #checks = 0;

  constructor(options: FakeSearchIndexOptions = {}) {
    this.id = options.id ?? 'postgres';
    this.can = { ...CAPABILITIES[this.id], ...options.can };
    if (this.can.warm) this.warm = (space) => this.#warm(space);
  }

  async ensureSpace(space: IndexSpace): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'ensureSpace');
    this.#checkSpace(space);
    const name = spaceName(space);
    if (!this.#spaces.has(name)) this.#spaces.set(name, { space: { ...space }, chunks: new Map() });
  }

  async upsert(space: IndexSpace, chunks: IndexedChunk[]): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'upsert');
    this.#checkSpace(space);
    const stored = this.#spaces.get(spaceName(space));
    if (stored === undefined) {
      throw new VendorError({
        kind: 'not_found',
        adapter: this.id,
        status: 404,
        message: 'no such space: call ensureSpace first',
      });
    }
    for (const chunk of chunks) this.#checkChunk(chunk);
    for (const chunk of chunks) {
      stored.chunks.set(chunk.id, { chunk: copyChunk(chunk), words: new Set(wordsOf(chunk.text)) });
    }
  }

  async remove(space: IndexSpace, by: RemoveBy): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'remove');
    this.#checkSpace(space);
    if ('docId' in by) this.#checkDocId(by.docId);
    const stored = this.#spaces.get(spaceName(space));
    if (stored === undefined) return;
    if ('chunkIds' in by) {
      for (const id of by.chunkIds) stored.chunks.delete(id);
      return;
    }
    for (const [id, entry] of stored.chunks) {
      if (entry.chunk.docId === by.docId) stored.chunks.delete(id);
    }
  }

  async dropSpace(space: IndexSpace): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'dropSpace');
    this.#checkSpace(space);
    this.#spaces.delete(spaceName(space));
  }

  async search(space: IndexSpace, query: IndexQuery): Promise<IndexHit[]> {
    this.#searches.push({ space: { ...space }, query: copyQuery(query) });
    this.#failures.throwIfPlanned(this.id, 'search');
    this.#checkSpace(space);
    this.#checkQuery(query);
    if (this.#latencyMs > query.timeoutMs) {
      throw new VendorError({ kind: 'timeout', adapter: this.id, message: `no answer within ${query.timeoutMs} ms` });
    }
    const stored = this.#spaces.get(spaceName(space));
    if (stored === undefined) return [];
    const docIds = query.docIds === undefined ? null : new Set(query.docIds);
    const candidates = [...stored.chunks.values()].filter(
      ({ chunk }) =>
        (docIds === null || docIds.has(chunk.docId)) && (query.lang === undefined || chunk.lang === query.lang),
    );

    const terms = new Set(wordsOf(query.text));
    const byKeyword = best(
      candidates.map(({ chunk, words }) => ({ chunk, score: overlap(terms, words) })).filter((r) => r.score > 0),
      query.topK,
    );
    const vector = query.vector;
    if (query.mode === 'keyword' || vector === undefined || !this.can.hybrid) {
      return byKeyword.map(({ chunk, score }) => ({ chunkId: chunk.id, score, matchedBy: ['keyword'] }));
    }
    const byVector = best(
      candidates.map(({ chunk }) => ({ chunk, score: cosine(vector, chunk.vector) })),
      query.topK,
    );
    return fuse(byKeyword, byVector, query.topK);
  }

  async count(space: IndexSpace, filter?: { docId: string }): Promise<number> {
    this.#failures.throwIfPlanned(this.id, 'count');
    this.#checkSpace(space);
    if (filter !== undefined) this.#checkDocId(filter.docId);
    const stored = this.#spaces.get(spaceName(space));
    if (stored === undefined) return 0;
    if (filter === undefined) return stored.chunks.size;
    let count = 0;
    for (const { chunk } of stored.chunks.values()) if (chunk.docId === filter.docId) count += 1;
    return count;
  }

  async presentIds(space: IndexSpace, chunkIds: string[]): Promise<string[]> {
    this.#failures.throwIfPlanned(this.id, 'presentIds');
    this.#checkSpace(space);
    const stored = this.#spaces.get(spaceName(space));
    if (stored === undefined) return [];
    return [...new Set(chunkIds)].filter((id) => stored.chunks.has(id));
  }

  async check(): Promise<void> {
    this.#checks += 1;
    this.#failures.throwIfPlanned(this.id, 'check');
  }

  /**
   * Test control: how long each search takes, in milliseconds (default 0). A search slower than
   * its `timeoutMs` throws VendorError `timeout` at once: the fake has no timers.
   */
  setSearchLatency(ms: number): void {
    this.#latencyMs = ms;
  }

  /** Test control: every search asked, oldest first, including searches that failed. */
  get searches(): Array<{ space: IndexSpace; query: IndexQuery }> {
    return this.#searches.map(({ space, query }) => ({ space: { ...space }, query: copyQuery(query) }));
  }

  /** Test control: every space warmed, oldest first. */
  get warmed(): IndexSpace[] {
    return this.#warmed.map((space) => ({ ...space }));
  }

  /** Test control: a space's chunks in chunk ID order; empty when the space doesn't exist. */
  chunksIn(space: IndexSpace): IndexedChunk[] {
    const stored = this.#spaces.get(spaceName(space));
    if (stored === undefined) return [];
    return [...stored.chunks.values()].map(({ chunk }) => copyChunk(chunk)).sort((a, b) => compare(a.id, b.id));
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#checks;
  }

  /** Test control: every space that exists, ordered by organization, generation and fingerprint. */
  spaces(): IndexSpace[] {
    return [...this.#spaces.values()]
      .map(({ space }) => ({ ...space }))
      .sort(
        (a, b) => compare(a.orgId, b.orgId) || a.generation - b.generation || compare(a.fingerprint, b.fingerprint),
      );
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) throw `failure`:
   * a VendorError of that kind naming this adapter, or the given error itself.
   */
  failNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: IndexMethod } = {},
  ): void {
    this.#failures.add(failure, options.method, options.times ?? 1);
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  failAlways(failure: VendorFailureKind | VendorError = 'unavailable', options: { method?: IndexMethod } = {}): void {
    this.#failures.add(failure, options.method, Number.POSITIVE_INFINITY);
  }

  /** Test control: cancels every planned failure, but not the search latency. */
  recover(): void {
    this.#failures.clear();
  }

  async #warm(space: IndexSpace): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'warm');
    this.#checkSpace(space);
    this.#warmed.push({ ...space });
  }

  #checkSpace(space: IndexSpace): void {
    if (space.orgId.length === 0) throw this.#invalid('a space needs an organization (7.6, "Tenancy")');
    if (!Number.isInteger(space.generation) || space.generation < 0) {
      throw this.#invalid('a generation is a whole number');
    }
    if (space.fingerprint.length === 0) throw this.#invalid('a space needs the fingerprint of its embedding model');
  }

  #checkDocId(docId: string): void {
    if (docId.length === 0) throw this.#invalid('a document filter needs a document ID');
  }

  #checkChunk(chunk: IndexedChunk): void {
    if (chunk.id.length === 0 || chunk.docId.length === 0) throw this.#invalid('a chunk needs an ID and a document ID');
    if (!CHUNK_KINDS.has(chunk.kind)) throw this.#invalid(`unknown chunk kind ${chunk.kind}`);
    this.#checkVector(chunk.vector);
  }

  #checkQuery(query: IndexQuery): void {
    if (query.mode !== 'hybrid' && query.mode !== 'keyword') throw this.#invalid(`unknown mode ${query.mode}`);
    if (!Number.isInteger(query.topK) || query.topK < 1)
      throw this.#invalid('topK must be a whole number of at least 1');
    if (!(query.timeoutMs > 0)) throw this.#invalid('timeoutMs must be positive');
    if (query.vector !== undefined) this.#checkVector(query.vector);
  }

  #checkVector(vector: number[]): void {
    if (vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
      throw this.#invalid(`a vector has ${EMBEDDING_DIMENSIONS} finite numbers`);
    }
  }

  #invalid(message: string): VendorError {
    return new VendorError({ kind: 'invalid_request', adapter: this.id, status: 400, message });
  }
}

function spaceName(space: IndexSpace): string {
  return JSON.stringify([space.orgId, space.generation, space.fingerprint]);
}

function wordsOf(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().match(WORD) ?? [];
}

/** The share of the query's distinct words that the chunk contains. */
function overlap(terms: ReadonlySet<string>, words: ReadonlySet<string>): number {
  if (terms.size === 0) return 0;
  let found = 0;
  for (const term of terms) if (words.has(term)) found += 1;
  return found / terms.size;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

function best(ranked: Ranked[], topK: number): Ranked[] {
  return ranked.sort((a, b) => b.score - a.score || compare(a.chunk.id, b.chunk.id)).slice(0, topK);
}

function fuse(byKeyword: Ranked[], byVector: Ranked[], topK: number): IndexHit[] {
  const hits = new Map<string, IndexHit>();
  const add = (list: Ranked[], by: 'keyword' | 'vector'): void => {
    list.forEach(({ chunk }, index) => {
      const hit = hits.get(chunk.id) ?? { chunkId: chunk.id, score: 0, matchedBy: [] };
      hit.score += 1 / (RRF_K + index + 1);
      hit.matchedBy.push(by);
      hits.set(chunk.id, hit);
    });
  };
  add(byKeyword, 'keyword');
  add(byVector, 'vector');
  return [...hits.values()].sort((a, b) => b.score - a.score || compare(a.chunkId, b.chunkId)).slice(0, topK);
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function copyChunk(chunk: IndexedChunk): IndexedChunk {
  return { ...chunk, vector: [...chunk.vector] };
}

function copyQuery(query: IndexQuery): IndexQuery {
  const copy: IndexQuery = { ...query };
  if (query.vector !== undefined) copy.vector = [...query.vector];
  if (query.docIds !== undefined) copy.docIds = [...query.docIds];
  return copy;
}

/** Planned failures (a test control): the first rule that matches a call throws, until it runs out. */
class FailurePlan<M extends string> {
  #rules: Array<{ failure: VendorFailureKind | VendorError; method: M | undefined; left: number }> = [];

  add(failure: VendorFailureKind | VendorError, method: M | undefined, times: number): void {
    this.#rules.push({ failure, method, left: times });
  }

  clear(): void {
    this.#rules = [];
  }

  throwIfPlanned(adapter: string, method: M): void {
    const rule = this.#rules.find((r) => r.left > 0 && (r.method === undefined || r.method === method));
    if (rule === undefined) return;
    rule.left -= 1;
    if (typeof rule.failure !== 'string') throw rule.failure;
    throw new VendorError({ kind: rule.failure, adapter, message: `injected ${rule.failure} failure in ${method}` });
  }
}
