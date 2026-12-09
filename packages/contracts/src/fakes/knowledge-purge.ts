// FakeKnowledgePurge: what the organization purge asks of knowledge (7.7; QUESTIONS.md Q257), over the
// contracts' FakeSearchIndex for each external index. W1-API's purge tests give it spaces with
// `addSpace`, make an index fail with `failIndex`, and read what the purge asked with `dropCalls` and
// `afterPurgeCalls`; its own run drives it with the suite's driver methods, which are its controls.

import type { OrgId } from '../common.ts';
import { EMBEDDING_DIMENSIONS } from '../constants.ts';
import type { DeletionStoreRecord } from '../documents.ts';
import type { KnowledgePurge } from '../domains/knowledge-purge.ts';
import type { ExternalIndexId, KnowledgePurgeDriver } from '../suites/knowledge-purge.ts';
import type { IndexedChunk, IndexSpace } from '../vendors/search-index.ts';
import { FakeSearchIndex } from './search-index.ts';

export interface FakeKnowledgePurgeOptions {
  /** The external indexes; each defaults to a new FakeSearchIndex with that ID. */
  indexes?: Partial<Record<ExternalIndexId, FakeSearchIndex>>;
  /** The clock for `verified_at`. Default: the system clock. */
  now?: () => Date;
}

/** One space as `kb_index_state` lists it. */
interface ListedSpace {
  index: ExternalIndexId;
  space: IndexSpace;
}

/**
 * `dropSpaces` drops every space listed for the organization, in the order they were added, and
 * checks each counts 0; the first index that fails stops it with that index's VendorError, and what it
 * dropped stays dropped. Like W1-KNOW's `kb_index_state` rows, the listing keeps a dropped space until
 * the purge deletes the organization's rows, so a second call drops it again, which an index allows,
 * and answers for it again. It answers with one record per index, in the order the indexes were first
 * listed, timed by `options.now`. `afterPurge` checks its counts and records them.
 *
 * Test controls: `addSpace`, `count`, `failIndex`, `index`, `dropCalls`, `afterPurgeCalls`.
 */
export class FakeKnowledgePurge implements KnowledgePurge, KnowledgePurgeDriver {
  readonly #indexes: Record<ExternalIndexId, FakeSearchIndex>;
  readonly #now: () => Date;
  readonly #listed: ListedSpace[] = [];
  readonly #dropCalls: OrgId[] = [];
  readonly #afterPurgeCalls: Array<{ orgId: OrgId; deleted: Record<string, number> }> = [];

  constructor(options: FakeKnowledgePurgeOptions = {}) {
    this.#indexes = {
      turbopuffer: options.indexes?.turbopuffer ?? new FakeSearchIndex({ id: 'turbopuffer' }),
      kosha: options.indexes?.kosha ?? new FakeSearchIndex({ id: 'kosha' }),
    };
    this.#now = options.now ?? (() => new Date());
  }

  async dropSpaces(orgId: OrgId): Promise<readonly DeletionStoreRecord[]> {
    if (orgId.length === 0) throw new TypeError('dropSpaces needs an organization');
    this.#dropCalls.push(orgId);
    const spaces = new Map<ExternalIndexId, number>();
    for (const { index, space } of this.#listed) {
      if (space.orgId !== orgId) continue;
      const adapter = this.#indexes[index];
      await adapter.dropSpace(space);
      const left = await adapter.count(space);
      if (left !== 0) {
        throw new Error(
          `${index} still counts ${left} chunks in a dropped space of ${orgId}, generation ${space.generation}`,
        );
      }
      spaces.set(index, (spaces.get(index) ?? 0) + 1);
    }
    const verifiedAt = this.#now().toISOString();
    return [...spaces].map(([index, count]) => ({
      store: 'search_index',
      adapter: index,
      counts: { index_spaces: count },
      verified_at: verifiedAt,
    }));
  }

  async afterPurge(orgId: OrgId, deleted: Readonly<Record<string, number>>): Promise<void> {
    if (orgId.length === 0) throw new TypeError('afterPurge needs an organization');
    for (const [table, count] of Object.entries(deleted)) {
      if (!Number.isInteger(count) || count < 0) {
        throw new TypeError(`afterPurge's count for ${table} is a whole number of rows, zero or more`);
      }
    }
    this.#afterPurgeCalls.push({ orgId, deleted: { ...deleted } });
  }

  // Test controls (KnowledgePurgeDriver) -----------------------------------------------------------

  /** Test control: lists the space for its organization and puts `chunks` chunks in it (KnowledgePurgeDriver). */
  async addSpace(index: ExternalIndexId, space: IndexSpace, chunks: number): Promise<void> {
    const adapter = this.#indexes[index];
    await adapter.ensureSpace(space);
    const made: IndexedChunk[] = [];
    for (let i = 0; i < chunks; i++) {
      const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
      vector[i % EMBEDDING_DIMENSIONS] = 1;
      made.push({
        id: `chk_${space.orgId}_g${space.generation}_${i}`,
        docId: `doc_${space.orgId}_1`,
        text: `Chunk ${i} of a test document.`,
        vector,
        lang: 'en',
        kind: 'document',
      });
    }
    if (made.length > 0) await adapter.upsert(space, made);
    const listed = this.#listed.some(
      (entry) =>
        entry.index === index &&
        entry.space.orgId === space.orgId &&
        entry.space.generation === space.generation &&
        entry.space.fingerprint === space.fingerprint,
    );
    if (!listed) this.#listed.push({ index, space: { ...space } });
  }

  /** Test control: the chunks the space holds in that index now (KnowledgePurgeDriver). */
  count(index: ExternalIndexId, space: IndexSpace): Promise<number> {
    return this.#indexes[index].count(space);
  }

  /** Test control: while true, every call to that index fails with VendorError `unavailable` (KnowledgePurgeDriver). */
  failIndex(index: ExternalIndexId, failing: boolean): void {
    if (failing) this.#indexes[index].failAlways('unavailable');
    else this.#indexes[index].recover();
  }

  /** Test control: the FakeSearchIndex behind an external index, for finer failures. */
  index(index: ExternalIndexId): FakeSearchIndex {
    return this.#indexes[index];
  }

  /** Test control: the organizations `dropSpaces` was called for, in order, failed calls included. */
  get dropCalls(): OrgId[] {
    return [...this.#dropCalls];
  }

  /** Test control: every `afterPurge` call that passed its checks, in order. */
  get afterPurgeCalls(): Array<{ orgId: OrgId; deleted: Record<string, number> }> {
    return this.#afterPurgeCalls.map((call) => ({ orgId: call.orgId, deleted: { ...call.deleted } }));
  }
}
