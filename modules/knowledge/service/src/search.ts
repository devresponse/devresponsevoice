// searchKnowledge's search and the call's warm-up (design 7.6 "Search", "Failover", "Cold spaces";
// 10.3 searchKnowledge; docs/briefs/W1-KNOW.md "Search"). The question is embedded with the active
// embedder, cached in memory per organization and text; the active index gives its top
// KNOWLEDGE_SEARCH.TOP_K through failover, within KNOWLEDGE_SEARCH.TIMEOUT_MS; Postgres answers when it
// fails or is late; the hits' chunks are read back under row-level security, keeping only chunks of
// `ready` documents; and the result is trimmed to SEARCH_KNOWLEDGE_MAX_TOKENS (contracts Q151).
//
// A space whose vectors come from another embedding model than the active one (a re-embed after an
// embeddings switch, 7.6 "Generations") is searched by keyword alone, and so is every space while the
// question's embedding fails or is late (QUESTIONS.md Q20).

import type { DomainServices } from '@devresponse/voice-api-kit';
import {
  type AdapterLookup,
  DomainError,
  type Embedder,
  type Failover,
  type FindPassagesInput,
  type FoundPassage,
  type IndexHit,
  type IndexQuery,
  type IndexSpace,
  KNOWLEDGE_SEARCH,
  knowledgeTokens,
  type OrgId,
  type OrgTransaction,
  SEARCH_KNOWLEDGE_MAX_TOKENS,
  type SearchIndex,
  type ToolPassage,
  VendorError,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { orgDb } from '@devresponse/voice-db';
import { POSTGRES_INDEX } from './generations.ts';
import type { KnowledgeDatabase } from './tables.ts';
import { isVector } from './vectors.ts';

/**
 * How long a search waits for the question's embedding before it goes on by keyword alone
 * (QUESTIONS.md Q20). The embedding carries on and fills the cache when it lands, so the same
 * question asked again gets the hybrid search.
 */
export const QUERY_EMBEDDING_WAIT_MS = 1_000;

/** The most questions the embedding cache holds; the oldest goes first (QUESTIONS.md Q20). */
export const QUERY_EMBEDDING_CACHE_MAX = 1_000;

/** What search and warm-up reach: the adapter lookup and failover, read when a search runs. */
export interface SearchDeps {
  now: () => Date;
  logger: Logger | undefined;
  adapters: AdapterLookup | undefined;
  domains: Partial<DomainServices> | undefined;
}

interface QueryVector {
  /** The embedding model that made it; it compares only with a space of the same fingerprint. */
  fingerprint: string;
  vector: number[];
}

const UNAVAILABLE = "Knowledge search isn't answering right now. Offer to take a message.";

/**
 * The organization's search and warm-up, with the question embeddings it cached. One per service: the
 * cache lives as long as the process (7.6: "cached 10 minutes per organization and text").
 */
export class KnowledgeSearch {
  readonly #deps: SearchDeps;
  readonly #cache = new Map<string, QueryVector & { expiresAt: number }>();

  constructor(deps: SearchDeps) {
    this.#deps = deps;
  }

  /**
   * searchKnowledge's answer: the best passages for the question, best first, trimmed to
   * SEARCH_KNOWLEDGE_MAX_TOKENS. Refuses with `unavailable` when neither the active index nor Postgres
   * answers in time.
   */
  async search(tx: OrgTransaction, text: string): Promise<ToolPassage[]> {
    const hits = await this.#hits(tx, text, KNOWLEDGE_SEARCH.TOP_K);
    return trimPassages(await passagesOf(tx, hits), SEARCH_KNOWLEDGE_MAX_TOKENS);
  }

  /**
   * findPassages (21.1): the same search for a text chat, with titles and the caller's own budget.
   * `keywordOnly` skips the question's embedding, so an instant answer calls no vendor.
   */
  async passages(tx: OrgTransaction, input: FindPassagesInput): Promise<FoundPassage[]> {
    const hits = await this.#hits(tx, input.query, KNOWLEDGE_SEARCH.TOP_K, input.keywordOnly);
    if (hits.length === 0) return [];
    const rows = await readableChunks(tx, hits);
    const found: FoundPassage[] = [];
    for (const hit of hits) {
      const row = rows.get(hit.chunkId);
      if (row === undefined || found.some((passage) => passage.chunkId === row.id)) continue;
      // A FAQ's chunk is its question, then its answer on the next line; a service's starts with its
      // name (src/fact-chunks.ts).
      const title =
        row.kind === 'document'
          ? row.title
          : ((row.kind === 'faq' ? row.text.split('\n')[0] : /^.*?(?=[.!?](?:\s|$))/.exec(row.text)?.[0]) ?? null);
      const documentId = row.kind === 'document' ? row.doc_id : null;
      found.push({ chunkId: row.id, kind: row.kind, documentId, title, text: row.text });
    }
    return trimPassages(found, input.maxTokens);
  }

  /**
   * `POST /v1/knowledge/search` (10.4): the same search as the agent's, answered as the documents'
   * chunks it found, best first, each with its page and the index's score, untrimmed. FAQs and services
   * are left out, since a result names its document (QUESTIONS.md Q23).
   */
  async documentChunks(tx: OrgTransaction, text: string, topK: number): Promise<DocumentChunkHit[]> {
    const hits = await this.#hits(tx, text, topK);
    if (hits.length === 0) return [];
    const rows = await readableChunks(tx, hits);
    const found: DocumentChunkHit[] = [];
    for (const hit of hits) {
      const row = rows.get(hit.chunkId);
      if (row === undefined || row.kind !== 'document' || row.doc_id === null) continue;
      found.push({ document_id: row.doc_id, chunk_id: row.id, text: row.text, page: row.page, score: hit.score });
    }
    return found;
  }

  /** The index's hits for the question, best first: the active index's, or Postgres's when it fails. */
  async #hits(tx: OrgTransaction, text: string, topK: number, keywordOnly = false): Promise<IndexHit[]> {
    const { adapters, logger } = this.#deps;
    const failover = this.#deps.domains?.failover;
    if (adapters === undefined || failover === undefined) {
      logger?.error('knowledge.search_not_wired', { org_id: tx.orgId });
      throw new DomainError('unavailable', UNAVAILABLE);
    }
    const spaces = await activeSpaces(tx);
    // Nothing of the organization's is in any index yet: no document, FAQ or service to find.
    if (spaces.size === 0) return [];

    const vector = keywordOnly ? null : await this.#queryVector(tx.orgId, text, spaces, adapters, failover);
    const timeoutMs = KNOWLEDGE_SEARCH.TIMEOUT_MS;
    const queryFor = (space: IndexSpace): IndexQuery =>
      vector !== null && vector.fingerprint === space.fingerprint
        ? { text, vector: vector.vector, mode: 'hybrid', topK, timeoutMs }
        : { text, mode: 'keyword', topK, timeoutMs };

    let hits: IndexHit[] | null = null;
    // The index failover ran the search on; none when it refused before calling it (an open breaker).
    const asked: { index: string | null } = { index: null };
    try {
      hits = await failover.withFailover('search.index', async (index) => {
        asked.index = index.id;
        const space = spaces.get(index.id);
        // The active index holds no space of the organization yet (an external index still filling
        // from the outbox): Postgres, which holds everything, answers.
        if (space === undefined) return null;
        return searchWithin(index, space, queryFor(space));
      });
    } catch (error) {
      const failedOn = asked.index ?? (error instanceof VendorError ? error.adapter : null);
      if (failedOn === POSTGRES_INDEX) {
        // Postgres is the active index: there is nothing further to fall back to (7.6 "Failover").
        logger?.warn('knowledge.search_unavailable', { org_id: tx.orgId, adapter: failedOn, ...failureOf(error) });
        throw new DomainError('unavailable', UNAVAILABLE);
      }
      logger?.warn('knowledge.search_fell_back', { org_id: tx.orgId, adapter: failedOn, ...failureOf(error) });
    }
    return hits ?? (await this.#postgres(tx, spaces, queryFor));
  }

  /**
   * 7.6 "Cold spaces": asks the active index to warm the organization's space when it has a `ready`
   * document and the index can warm (QUESTIONS.md Q152 of the contracts). Never throws, and never
   * holds the call's start longer than KNOWLEDGE_SEARCH.TIMEOUT_MS: a slow warm-up carries on alone.
   */
  async warm(tx: OrgTransaction): Promise<void> {
    const { adapters, logger } = this.#deps;
    const failover = this.#deps.domains?.failover;
    if (adapters === undefined || failover === undefined) return;
    try {
      // Postgres can't warm (its data is next to the search), so most calls stop here.
      if (!adapters.adapterFor('search.index').can.warm) return;
      const document = await orgDb<KnowledgeDatabase>(tx)
        .selectFrom('kb_docs')
        .select('id')
        .where('status', '=', 'ready')
        .limit(1)
        .executeTakeFirst();
      if (document === undefined) return;
      const spaces = await activeSpaces(tx);
      const warming = failover.withFailover('search.index', async (index) => {
        const space = spaces.get(index.id);
        if (!index.can.warm || index.warm === undefined || space === undefined) return;
        await index.warm(space);
      });
      const outcome = await within(warming, KNOWLEDGE_SEARCH.TIMEOUT_MS);
      if (outcome.late) logger?.info('knowledge.warm_slow', { org_id: tx.orgId });
    } catch (error) {
      // A failed warm-up only slows the call's first search (7.6 "Cold spaces").
      logger?.warn('knowledge.warm_failed', { org_id: tx.orgId, ...failureOf(error) });
    }
  }

  /** Postgres's answer, pinned to it: the fallback (7.6 "Failover"; docs/briefs/W1-KNOW.md "Search"). */
  async #postgres(
    tx: OrgTransaction,
    spaces: ReadonlyMap<string, IndexSpace>,
    queryFor: (space: IndexSpace) => IndexQuery,
  ): Promise<IndexHit[]> {
    const { adapters, logger } = this.#deps;
    const space = spaces.get(POSTGRES_INDEX);
    // Postgres holds every chunk the other indexes do: without its space there is nothing to find.
    if (space === undefined) return [];
    const index = adapters?.adapter('search.index', POSTGRES_INDEX) ?? null;
    if (index === null) {
      logger?.error('knowledge.search_unavailable', { org_id: tx.orgId, adapter: POSTGRES_INDEX, reason: 'not coded' });
      throw new DomainError('unavailable', UNAVAILABLE);
    }
    try {
      return await searchWithin(index, space, queryFor(space));
    } catch (error) {
      logger?.warn('knowledge.search_unavailable', { org_id: tx.orgId, adapter: POSTGRES_INDEX, ...failureOf(error) });
      throw new DomainError('unavailable', UNAVAILABLE);
    }
  }

  /**
   * The question's vector, from the cache or the active embedder (with the organization's own key,
   * contracts Q17), or null: when no space holds the active embedder's vectors (a re-embed), when the
   * embedding fails, or while it is late (QUESTIONS.md Q20).
   */
  async #queryVector(
    orgId: OrgId,
    text: string,
    spaces: ReadonlyMap<string, IndexSpace>,
    adapters: AdapterLookup,
    failover: Failover,
  ): Promise<QueryVector | null> {
    const { now, logger } = this.#deps;
    let active: Embedder;
    try {
      active = adapters.adapterFor('embeddings');
    } catch (error) {
      logger?.warn('knowledge.query_embedding_failed', { org_id: orgId, ...failureOf(error) });
      return null;
    }
    if (![...spaces.values()].some((space) => space.fingerprint === active.fingerprint)) return null;

    const key = `${orgId}\n${text}`;
    const cached = this.#cache.get(key);
    if (cached !== undefined && cached.expiresAt > now().getTime() && cached.fingerprint === active.fingerprint) {
      return { fingerprint: cached.fingerprint, vector: cached.vector };
    }
    const embedding = failover
      .withFailover(
        'embeddings',
        async (embedder) => {
          const [vector] = await embedder.embed([text], { inputType: 'query' });
          if (!isVector(vector)) throw new Error('the embedder answered a malformed vector');
          return { fingerprint: embedder.fingerprint, vector };
        },
        { orgId },
      )
      .then((made) => {
        this.#remember(key, made);
        return made;
      });
    try {
      const outcome = await within(embedding, QUERY_EMBEDDING_WAIT_MS);
      if (outcome.late) {
        logger?.warn('knowledge.query_embedding_slow', { org_id: orgId, waited_ms: QUERY_EMBEDDING_WAIT_MS });
        return null;
      }
      return outcome.value;
    } catch (error) {
      logger?.warn('knowledge.query_embedding_failed', { org_id: orgId, ...failureOf(error) });
      return null;
    }
  }

  #remember(key: string, made: QueryVector): void {
    const nowMs = this.#deps.now().getTime();
    for (const [old, entry] of this.#cache) {
      if (entry.expiresAt <= nowMs) this.#cache.delete(old);
    }
    this.#cache.delete(key);
    while (this.#cache.size >= QUERY_EMBEDDING_CACHE_MAX) {
      const oldest = this.#cache.keys().next();
      if (oldest.done === true) break;
      this.#cache.delete(oldest.value);
    }
    this.#cache.set(key, { ...made, expiresAt: nowMs + KNOWLEDGE_SEARCH.QUERY_EMBEDDING_CACHE_TTL_MS });
  }
}

/**
 * The organization's active space in each index (`kb_index_state`, status `active`), by adapter. A
 * space's generation and fingerprint say which vectors it holds (7.6 "Generations").
 */
async function activeSpaces(tx: OrgTransaction): Promise<Map<string, IndexSpace>> {
  const rows = await orgDb<KnowledgeDatabase>(tx)
    .selectFrom('kb_index_state')
    .select(['adapter', 'generation', 'fingerprint'])
    .where('status', '=', 'active')
    .orderBy('generation')
    .execute();
  const spaces = new Map<string, IndexSpace>();
  // One active generation per index; were there two, the newer answers.
  for (const row of rows) {
    spaces.set(row.adapter, { orgId: tx.orgId, generation: row.generation, fingerprint: row.fingerprint });
  }
  return spaces;
}

/**
 * The index's hits, or a VendorError `timeout` naming it past KNOWLEDGE_SEARCH.TIMEOUT_MS, which counts
 * toward its breaker inside failover (7.3). A late search carries on alone, its answer unused.
 */
async function searchWithin(index: SearchIndex, space: IndexSpace, query: IndexQuery): Promise<IndexHit[]> {
  const outcome = await within(index.search(space, query), query.timeoutMs);
  if (outcome.late) {
    throw new VendorError({ kind: 'timeout', adapter: index.id, message: `no answer within ${query.timeoutMs} ms` });
  }
  return outcome.value;
}

type Within<T> = { late: false; value: T } | { late: true };

/** Waits for `work` at most `ms`. A failure before then is thrown; one after it is dropped. */
async function within<T>(work: Promise<T>, ms: number): Promise<Within<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Within<T>>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), ms);
  });
  const done = work.then((value): Within<T> => ({ late: false, value }));
  // Whoever loses the race below, a later failure of `work` has no one left to tell.
  done.catch(() => {});
  try {
    return await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A document chunk as `POST /v1/knowledge/search` answers it (10.4 KnowledgeSearchResult). */
export interface DocumentChunkHit {
  document_id: string;
  chunk_id: string;
  text: string;
  page: number | null;
  score: number;
}

/**
 * The hits' chunks that calls may use, by ID, read as the organization: row-level security drops any
 * ID it doesn't own (7.6 "Search"), and a document's chunks count only while it is `ready`, so a
 * document leaves calls the moment its deletion commits (7.7). FAQs and services have no document;
 * their chunks go with their fact.
 */
async function readableChunks(tx: OrgTransaction, hits: readonly IndexHit[]) {
  const rows = await orgDb<KnowledgeDatabase>(tx)
    .selectFrom('kb_chunks as c')
    .leftJoin('kb_docs as d', (join) => join.onRef('d.org_id', '=', 'c.org_id').onRef('d.id', '=', 'c.doc_id'))
    .select(['c.id', 'c.kind', 'c.doc_id', 'c.text', 'c.page', 'd.status', 'd.title'])
    .where(
      'c.id',
      'in',
      hits.map((hit) => hit.chunkId),
    )
    .execute();
  return new Map(rows.filter((row) => row.kind !== 'document' || row.status === 'ready').map((row) => [row.id, row]));
}

/** The hits' chunks as passages, in the hits' order, each once (readableChunks). */
async function passagesOf(tx: OrgTransaction, hits: readonly IndexHit[]): Promise<ToolPassage[]> {
  if (hits.length === 0) return [];
  const rows = await readableChunks(tx, hits);
  const passages: ToolPassage[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const row = rows.get(hit.chunkId);
    if (row === undefined || seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.kind === 'document') {
      if (row.doc_id === null) continue;
      passages.push({ text: row.text, kind: 'document', document_id: row.doc_id });
    } else {
      passages.push({ text: row.text, kind: row.kind, document_id: null });
    }
  }
  return passages;
}

/**
 * Best first, whole passages while their `knowledgeTokens` fit `budget`; the first that doesn't is cut
 * after its last whole word that fits, and nothing follows it (7.6 "trimmed to 380 tokens"; contracts
 * Q151). The best passage is never dropped: when not even its first word fits, it is cut within that
 * word, between code points. The contracts' fake trims the same way.
 */
export function trimPassages<P extends { text: string }>(passages: readonly P[], budget: number): P[] {
  const kept: P[] = [];
  let left = budget;
  for (const passage of passages) {
    const tokens = knowledgeTokens(passage.text);
    if (tokens <= left) {
      kept.push({ ...passage });
      left -= tokens;
      continue;
    }
    let start = longestStart(passage.text, wordEnds(passage.text), left);
    if (start.length === 0 && kept.length === 0) start = longestStart(passage.text, codePointEnds(passage.text), left);
    if (start.length > 0) kept.push({ ...passage, text: start });
    break;
  }
  return kept;
}

/**
 * The longest start of `text` that ends at one of `ends` (offsets, ascending) and has at most `budget`
 * tokens; empty when none fits. A longer start never has fewer tokens, so a binary search finds it.
 */
function longestStart(text: string, ends: readonly number[], budget: number): string {
  let best = '';
  let low = 0;
  let high = ends.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const start = text.slice(0, ends[middle]);
    if (knowledgeTokens(start) <= budget) {
      best = start;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** Where each whitespace-separated word of `text` ends, as UTF-16 offsets. */
function wordEnds(text: string): number[] {
  return Array.from(text.matchAll(/\S+/g), (word) => word.index + word[0].length);
}

/** Where each code point of `text` ends, as UTF-16 offsets, so a cut never splits a surrogate pair. */
function codePointEnds(text: string): number[] {
  const ends: number[] = [];
  let offset = 0;
  for (const codePoint of text) {
    offset += codePoint.length;
    ends.push(offset);
  }
  return ends;
}

/** A failure's kind and message for a log line. */
function failureOf(error: unknown): { failure: string; error: string } {
  if (error instanceof VendorError) return { failure: error.kind, error: error.message };
  return { failure: 'error', error: error instanceof Error ? error.message : String(error) };
}
