// The KnowledgePurge contract (7.7 "Organization purge"; QUESTIONS.md Q257). W1-KNOW's implementation
// passes it, and so does FakeKnowledgePurge.
//
// The suite uses only the interface and the driver, which does what the interface can't express: give
// an organization a space in an external search index, as W1-KNOW's indexing leaves it (a
// `kb_index_state` row and the index's chunks), count what a space holds, and make an index fail.
// W1-KNOW's driver writes its own rows and puts the contracts' FakeSearchIndex behind each external
// index in the adapter lookup. `options.create()` returns a fresh subject with no spaces for every test.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { OrgId } from '../common.ts';
import { type DeletionStoreRecord, DeletionStoreRecordSchema } from '../documents.ts';
import type { KnowledgePurge } from '../domains/knowledge-purge.ts';
import type { IndexSpace, SearchIndex } from '../vendors/search-index.ts';
import type { CreateInstance, SuiteInstance } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/** A search index that keeps an organization's chunks outside the database, in spaces (7.6). */
export type ExternalIndexId = Exclude<SearchIndex['id'], 'postgres'>;

/** The subject's search indexes and `kb_index_state`, bound to the subject. A method may return a promise. */
export interface KnowledgePurgeDriver {
  /**
   * Gives `space.orgId` this space in `index`, as W1-KNOW's indexing leaves it: a `kb_index_state` row
   * naming the index, generation and fingerprint, and `chunks` chunks in that space of the index.
   */
  addSpace(index: ExternalIndexId, space: IndexSpace, chunks: number): Awaitable<unknown>;
  /** How many chunks the space holds in `index` now, read consistently (SearchIndex.count). */
  count(index: ExternalIndexId, space: IndexSpace): Awaitable<number>;
  /** While `failing` is true, every call to `index` fails with VendorError `unavailable`; then it answers again. */
  failIndex(index: ExternalIndexId, failing: boolean): Awaitable<unknown>;
}

/** How knowledgePurgeContract reaches the implementation under test. */
export interface KnowledgePurgeContractOptions {
  /** A fresh subject with no spaces, and its driver, for every test; `dispose` runs after the test. */
  create: CreateInstance<KnowledgePurge, KnowledgePurgeDriver>;
  /** Milliseconds allowed per test. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<KnowledgePurge, KnowledgePurgeDriver>;

const ORG_A: OrgId = 'org_purge_a';
const ORG_B: OrgId = 'org_purge_b';
const FINGERPRINT = 'embed-fake-1024-v1';

function space(orgId: OrgId, generation: number): IndexSpace {
  return { orgId, generation, fingerprint: FINGERPRINT };
}

/**
 * Checks what `dropSpaces` answered, one deletion record entry per index (7.7 step 5), and gives each
 * index's ID with its `index_spaces` count, in ID order.
 */
function evidence(records: readonly DeletionStoreRecord[]): Array<[string, number | undefined]> {
  const found: Array<[string, number | undefined]> = [];
  for (const record of records) {
    const parsed = DeletionStoreRecordSchema.parse(record);
    expect(parsed.store).toBe('search_index');
    expect(parsed.adapter).not.toBe('postgres');
    expect(parsed.verified_at).not.toBeNull();
    expect(found.some(([adapter]) => adapter === parsed.adapter)).toBe(false);
    found.push([parsed.adapter, parsed.counts.index_spaces]);
  }
  return found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function knowledgePurgeContract(name: string, options: KnowledgePurgeContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /** One test with a fresh instance, disposed of after it. */
  const test = (title: string, body: (instance: Instance) => Promise<void>): void => {
    it(
      title,
      async () => {
        const instance = await options.create();
        try {
          await body(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`KnowledgePurge contract: ${name}`, () => {
    test('does nothing, and answers with no index, for an organization with no spaces outside the database (7.7)', async ({
      subject,
    }) => {
      expect(evidence(await subject.dropSpaces(ORG_A))).toEqual([]);
    });

    test("drops each of the organization's spaces in every external index, and leaves another organization's alone (7.7)", async ({
      subject,
      driver,
    }) => {
      // Two generations side by side, as during a rebuild (7.6 "Generations"), in two indexes.
      await driver.addSpace('turbopuffer', space(ORG_A, 1), 3);
      await driver.addSpace('turbopuffer', space(ORG_A, 2), 2);
      await driver.addSpace('kosha', space(ORG_A, 1), 4);
      // Another organization, with the same generation and fingerprint.
      await driver.addSpace('turbopuffer', space(ORG_B, 1), 5);

      // The record's evidence: each index once, with the organization's spaces in it (7.7 step 5).
      expect(evidence(await subject.dropSpaces(ORG_A))).toEqual([
        ['kosha', 1],
        ['turbopuffer', 2],
      ]);

      expect(await driver.count('turbopuffer', space(ORG_A, 1))).toBe(0);
      expect(await driver.count('turbopuffer', space(ORG_A, 2))).toBe(0);
      expect(await driver.count('kosha', space(ORG_A, 1))).toBe(0);
      expect(await driver.count('turbopuffer', space(ORG_B, 1))).toBe(5);
    });

    test('throws while an index fails, and a later call finishes the job (7.7)', async ({ subject, driver }) => {
      await driver.addSpace('turbopuffer', space(ORG_A, 1), 3);
      await driver.addSpace('kosha', space(ORG_A, 1), 2);
      await driver.failIndex('kosha', true);

      let thrown: unknown = null;
      try {
        await subject.dropSpaces(ORG_A);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).not.toBeNull();

      await driver.failIndex('kosha', false);
      // The failing index dropped nothing: its space is still there for the next try.
      expect(await driver.count('kosha', space(ORG_A, 1))).toBe(2);
      // The call that finishes answers for every index, the one the failed call already emptied too.
      expect(evidence(await subject.dropSpaces(ORG_A))).toEqual([
        ['kosha', 1],
        ['turbopuffer', 1],
      ]);
      expect(await driver.count('turbopuffer', space(ORG_A, 1))).toBe(0);
      expect(await driver.count('kosha', space(ORG_A, 1))).toBe(0);
    });

    test('runs again safely once nothing is left, as a purge that crashed does (7.7)', async ({ subject, driver }) => {
      await driver.addSpace('kosha', space(ORG_A, 3), 1);
      expect(evidence(await subject.dropSpaces(ORG_A))).toEqual([['kosha', 1]]);
      expect(evidence(await subject.dropSpaces(ORG_A))).toEqual([['kosha', 1]]);
      expect(await driver.count('kosha', space(ORG_A, 3))).toBe(0);
    });

    test('afterPurge takes the rows the purge deleted, by table, and finishes', async ({ subject }) => {
      await subject.afterPurge(ORG_A, { kb_chunks: 12_000, kb_vectors: 12_000, org_facts: 40 });
      await subject.afterPurge(ORG_B, {});
    });
  });
}
