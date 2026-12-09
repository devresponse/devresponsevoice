// The SearchIndex contract (10.6; the knowledge search index, 7.6; 16, "Search index"). Postgres
// (W1-KNOW), turbopuffer (W3-TPUF) and Kosha (W3-KOSHA) pass it, and so does FakeSearchIndex.
//
// The suite uses only the interface and the driver of the subject's vendor side, which does what
// the interface can't express: make an organization, write the source tables the Postgres adapter
// searches, slow searches down, fail the vendor's next answer. `options.create()` returns a fresh
// subject and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import { EMBEDDING_DIMENSIONS, KNOWLEDGE_SEARCH } from '../constants.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import type { IndexedChunk, IndexHit, IndexQuery, IndexSpace, SearchIndex } from '../vendors/search-index.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;
type RemoveBy = Parameters<SearchIndex['remove']>[1];

/**
 * The optional features of searchIndexContract (SkipOption): `slow-searches`, searches the driver
 * can slow past their timeout (`slowSearches`); `failures`, injected vendor failures (`failNext`).
 */
export type SearchIndexFeature = 'slow-searches' | 'failures';

/**
 * The index's vendor side, bound to the subject. An adapter implements it over its HTTP-level vendor
 * fake, its sandbox or its test database; FakeSearchIndex's run implements it over the fake's
 * controls. `newOrgId` and `sourceWrites` are optional hooks: without them the suite makes up IDs and
 * writes through the interface alone. Every other method belongs to a feature: a test that needs a
 * missing one fails, naming it, unless its feature is in `skip`. A method may return a promise, which
 * the suite awaits; the results of `sourceWrites`, `slowSearches` and `failNext` are not used.
 */
export interface SearchIndexDriver {
  /**
   * A new organization ID for each space a test uses. The Postgres adapter's run creates the
   * organization here, so that row-level security admits it. Default: a made-up ID, new on every call.
   */
  newOrgId?(): Awaitable<string>;
  /**
   * For an index that searches the source tables rather than what `upsert` sends: the Postgres
   * adapter "needs no writes" (7.6, "Writes"), so its run writes and deletes `kb_chunks` and
   * `kb_vectors` rows here. The suite calls the interface's method first, then this one. Chunk and
   * document IDs are unique to each test, as in those tables.
   */
  sourceWrites?: {
    upsert(space: IndexSpace, chunks: IndexedChunk[]): unknown;
    remove(space: IndexSpace, by: RemoveBy): unknown;
    dropSpace(space: IndexSpace): unknown;
  };
  /**
   * Makes every later search answer later than KNOWLEDGE_SEARCH.TIMEOUT_MS, the timeout
   * `searchKnowledge` gives it (7.6, "Search"): an external index's vendor fake delays its answer
   * (`slow-searches`).
   */
  slowSearches?(): unknown;
  /**
   * Makes the vendor fail the subject's next request, whatever it is, in the way `kind` names: 503 for
   * `unavailable`; no answer in time for `timeout`; for `quota`, an exhausted quota or credit in the
   * form the vendor sends it (such as a 402, a 429 whose body names the quota as OpenAI's
   * `insufficient_quota` does, or another status whose body says so; Q6, Q194); a plain 429 for
   * `rate_limited`; 401 for `auth` (`failures`).
   */
  failNext?(kind: VendorFailureKind): unknown;
}

/** How searchIndexContract reaches the index under test, and the features it can't support. */
export interface SearchIndexContractOptions extends SkipOption<SearchIndexFeature> {
  /** A fresh index and its driver for every test; `dispose` runs after the test. Each test uses spaces of its own. */
  create: CreateInstance<SearchIndex, SearchIndexDriver>;
  /** Milliseconds allowed per test, for runs against a live sandbox. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<SearchIndex, SearchIndexDriver>;
type Library = Record<'price' | 'hours' | 'prix' | 'parking', IndexedChunk>;

/**
 * The failures a vendor causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one (Q6): an adapter that reports a vendor's exhausted
 * quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);
const FINGERPRINT = `contract:axis-vectors:${EMBEDDING_DIMENSIONS}`;
const HIT_FIELDS = ['chunkId', 'matchedBy', 'score'];

export function searchIndexContract(name: string, options: SearchIndexContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  const runTag = Date.now().toString(36);
  let orgs = 0;
  let tags = 0;

  /** What a test works with: a fresh index and driver, and helpers bound to them. */
  const workbench = (instance: Instance) => {
    const { subject: index, driver } = instance;
    const newOrgId = async (): Promise<string> => {
      if (driver.newOrgId !== undefined) return await driver.newOrgId();
      orgs += 1;
      return `org_contract_${runTag}_${orgs}`;
    };
    /** An ensured space of a new organization. */
    const newSpace = async (generation = 1): Promise<IndexSpace> => {
      const space = { orgId: await newOrgId(), generation, fingerprint: FINGERPRINT };
      await index.ensureSpace(space);
      return space;
    };
    const write = async (space: IndexSpace, chunks: IndexedChunk[]): Promise<void> => {
      await index.upsert(space, chunks);
      await driver.sourceWrites?.upsert(space, chunks);
    };
    const remove = async (space: IndexSpace, by: RemoveBy): Promise<void> => {
      await index.remove(space, by);
      await driver.sourceWrites?.remove(space, by);
    };
    const drop = async (space: IndexSpace): Promise<void> => {
      await index.dropSpace(space);
      await driver.sourceWrites?.dropSpace(space);
    };
    return { index, driver, newSpace, write, remove, drop };
  };
  type Workbench = ReturnType<typeof workbench>;

  /** Four chunks with IDs of the test's own. */
  const library = (): Library => {
    tags += 1;
    return chunksTagged(`${runTag}_${tags}`);
  };

  /**
   * One test, skipped when one of its features is in `options.skip`. `setup` gives a fresh index with
   * one ensured space of a new organization at generation 1, and chunks of the test's own; every
   * instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (setup: () => Promise<Workbench & { space: IndexSpace; chunks: Library }>) => Promise<void>,
    ...features: SearchIndexFeature[]
  ): void => {
    const skipped = features.find((feature) => options.skip?.includes(feature) === true) ?? null;
    testOrSkip(
      options.skip,
      skipped,
      title,
      async () => {
        const instances: Instance[] = [];
        try {
          await body(async () => {
            const instance = await options.create();
            instances.push(instance);
            const bench = workbench(instance);
            return { ...bench, space: await bench.newSpace(), chunks: library() };
          });
        } finally {
          for (const instance of instances.reverse()) await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`SearchIndex contract: ${name}`, () => {
    test('has the id postgres, turbopuffer or kosha, and its capabilities (10.6)', async (setup) => {
      const { index } = await setup();
      expect(['postgres', 'turbopuffer', 'kosha']).toContain(index.id);
      expect(typeof index.can.hybrid).toBe('boolean');
      expect(typeof index.can.warm).toBe('boolean');
      expect(typeof index.can.rerank).toBe('boolean');
    });

    test('has warm exactly when can.warm (10.6)', async (setup) => {
      const { index } = await setup();
      expect(typeof index.warm === 'function').toBe(index.can.warm);
    });

    test('warms a space when it can, and changes nothing in it (7.6, "Cold spaces")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      if (index.can.warm) {
        expect(typeof index.warm).toBe('function');
        expect(await index.warm?.(space)).toBeUndefined();
      } else {
        expect(index.warm).toBeUndefined();
      }
      expect(await index.count(space)).toBe(4);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    test('ensureSpace is safe to run twice (7.6)', async (setup) => {
      const { index, space } = await setup();
      await index.ensureSpace(space);
      expect(await index.count(space)).toBe(0);
    });

    test('finds a chunk right after it is written (16, "read-after-write")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    test('counts a space\'s chunks (7.6, "Drift")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(await index.count(space)).toBe(4);
    });

    test("counts one document's chunks, and none of a document it does not hold (7.7, deletion step 2; Q14)", async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(await index.count(space, { docId: chunks.price.docId })).toBe(2);
      expect(await index.count(space, { docId: chunks.prix.docId })).toBe(1);
      expect(await index.count(space, { docId: `${chunks.price.docId}_missing` })).toBe(0);
    });

    test('counts a removed document as zero at once: a consistent read (7.7, deletion step 2; Q14)', async (setup) => {
      const { index, space, chunks, write, remove } = await setup();
      await write(space, all(chunks));
      expect(await index.count(space, { docId: chunks.price.docId })).toBe(2);
      await remove(space, { docId: chunks.price.docId });
      expect(await index.count(space, { docId: chunks.price.docId })).toBe(0);
      expect(await index.count(space)).toBe(2);
    });

    test('presentIds returns the asked IDs the space holds, and no others (7.6, "Drift"; Q14)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, [chunks.price, chunks.hours, chunks.prix]);
      const asked = [chunks.parking.id, chunks.price.id, `${chunks.price.id}_missing`, chunks.prix.id];
      expect(sorted(await index.presentIds(space, asked))).toEqual(sorted([chunks.price.id, chunks.prix.id]));
    });

    test('presentIds of no IDs returns none (7.6, "Drift")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(await index.presentIds(space, [])).toEqual([]);
    });

    test('presentIds sees a write and a removal at once: a consistent read (7.6, "Drift"; Q14)', async (setup) => {
      const { index, space, chunks, write, remove } = await setup();
      const asked = all(chunks).map((chunk) => chunk.id);
      await write(space, [chunks.price, chunks.hours]);
      expect(sorted(await index.presentIds(space, asked))).toEqual(sorted([chunks.price.id, chunks.hours.id]));
      await remove(space, { chunkIds: [chunks.price.id] });
      await write(space, [chunks.parking]);
      expect(sorted(await index.presentIds(space, asked))).toEqual(sorted([chunks.hours.id, chunks.parking.id]));
    });

    test('upsert is idempotent by chunk ID (10.6)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      await write(space, all(chunks));
      expect(await index.count(space)).toBe(4);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    test('upsert replaces the chunk that has the same ID (10.6)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, [chunks.price]);
      await write(space, [{ ...chunks.price, text: 'Teeth whitening costs 300 dollars' }]);
      expect(await index.count(space)).toBe(1);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([]);
      expect(ids(await index.search(space, keyword('whitening')))).toEqual([chunks.price.id]);
    });

    test('keyword mode matches words and ignores the vector (10.6)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      const hits = await index.search(space, keyword('parking', { vector: axis(0) }));
      expect(ids(hits)).toEqual([chunks.parking.id]);
      expect(hits.map((hit) => hit.matchedBy)).toEqual([['keyword']]);
    });

    test('hybrid search returns keyword and vector matches and says how each matched; without can.hybrid, keyword matches alone (7.6, "Search")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      const hits = await index.search(space, keyword('parking', { mode: 'hybrid', vector: axis(0) }));
      if (index.can.hybrid) {
        const parking = hits.find((hit) => hit.chunkId === chunks.parking.id);
        const price = hits.find((hit) => hit.chunkId === chunks.price.id);
        expect(parking?.matchedBy).toContain('keyword');
        expect(price?.matchedBy).toContain('vector');
        expect(price?.matchedBy).not.toContain('keyword');
      } else {
        // An index that can't search by vector answers by keyword alone, as Postgres does without its HNSW index (7.6).
        expect(ids(hits)).toEqual([chunks.parking.id]);
        expect(hits.map((hit) => hit.matchedBy)).toEqual([['keyword']]);
      }
    });

    test('ranks a chunk matched both ways first in hybrid search; without can.hybrid, by keyword alone (7.6, "Search")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      const hits = await index.search(space, keyword('cleaning', { mode: 'hybrid', vector: axis(0) }));
      const [first] = hits;
      expect(first?.chunkId).toBe(chunks.price.id);
      if (index.can.hybrid) {
        expect([...(first?.matchedBy ?? [])].sort()).toEqual(['keyword', 'vector']);
      } else {
        expect(ids(hits)).toEqual([chunks.price.id]);
        expect(hits.map((hit) => hit.matchedBy)).toEqual([['keyword']]);
      }
    });

    test('answers by keyword alone when the query has no vector (7.6, "Generations")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      const hits = await index.search(space, keyword('parking', { mode: 'hybrid' }));
      expect(ids(hits)).toEqual([chunks.parking.id]);
      expect(hits.map((hit) => hit.matchedBy)).toEqual([['keyword']]);
    });

    test('returns at most topK hits, best first (10.6)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(await index.search(space, keyword('120', { topK: 1 }))).toHaveLength(1);
      const hits = await index.search(
        space,
        keyword('120', { mode: index.can.hybrid ? 'hybrid' : 'keyword', vector: axis(2), topK: 3 }),
      );
      expect(hits.length).toBeLessThanOrEqual(3);
      const scores = hits.map((hit) => hit.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    });

    test('returns chunk IDs, scores and how each matched, never the text (7.6, "Search")', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      const hits = await index.search(space, keyword('120', { mode: 'hybrid', vector: axis(0) }));
      expect(hits.length).toBeGreaterThan(0);
      for (const hit of hits) {
        expect(Object.keys(hit).sort()).toEqual(HIT_FIELDS);
        expect(typeof hit.chunkId).toBe('string');
        expect(Number.isFinite(hit.score)).toBe(true);
        expect(hit.matchedBy.length).toBeGreaterThan(0);
        expect(hit.matchedBy.every((by) => by === 'keyword' || by === 'vector')).toBe(true);
      }
    });

    test('filters by document (10.6)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(ids(await index.search(space, keyword('120', { docIds: [chunks.prix.docId] })))).toEqual([chunks.prix.id]);
    });

    test('filters by language (10.6)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      expect(ids(await index.search(space, keyword('120', { lang: 'fr' })))).toEqual([chunks.prix.id]);
    });

    test('never returns another organization\'s chunks (7.6, "Tenancy")', async (setup) => {
      const { index, space, chunks, write, newSpace } = await setup();
      const other = await newSpace();
      const theirs = library();
      await write(space, all(chunks));
      await write(other, [theirs.hours]);
      const found = ids(await index.search(other, keyword('cleaning', { mode: 'hybrid', vector: axis(0) })));
      const ours = new Set(all(chunks).map((chunk) => chunk.id));
      expect(found.filter((id) => ours.has(id))).toEqual([]);
      expect(await index.count(other)).toBe(1);
    });

    test('counts and finds only the space\'s own chunks, never another organization\'s (7.6, "Tenancy"; Q14)', async (setup) => {
      const { index, space, chunks, write, newSpace } = await setup();
      const other = await newSpace();
      await write(space, all(chunks));
      await write(other, [library().hours]);
      expect(await index.count(other, { docId: chunks.price.docId })).toBe(0);
      expect(
        await index.presentIds(
          other,
          all(chunks).map((chunk) => chunk.id),
        ),
      ).toEqual([]);
    });

    test('finds nothing when a search names another organization\'s document (16, "forged ID")', async (setup) => {
      const { index, space, chunks, write, newSpace } = await setup();
      const other = await newSpace();
      await write(space, all(chunks));
      await write(other, [library().hours]);
      const forged = keyword('120', {
        mode: 'hybrid',
        vector: axis(0),
        docIds: [chunks.price.docId, chunks.prix.docId],
      });
      expect(await index.search(other, forged)).toEqual([]);
    });

    test('refuses a space without an organization (7.6, "Tenancy")', async (setup) => {
      const { index } = await setup();
      const nobody = { orgId: '', generation: 1, fingerprint: FINGERPRINT };
      expect(await rejection(index.search(nobody, keyword('cleaning')))).not.toBeNull();
    });

    test('keeps generations apart, though they hold the same chunk IDs (7.6, "Generations")', async (setup) => {
      const { index, space, chunks, write, remove } = await setup();
      const next = { ...space, generation: 2 };
      await index.ensureSpace(next);
      await write(space, [chunks.price, chunks.hours]);
      await write(next, [{ ...chunks.price, vector: axis(7) }]);
      expect(await index.count(space)).toBe(2);
      expect(await index.count(next)).toBe(1);
      expect(await index.presentIds(next, [chunks.price.id, chunks.hours.id])).toEqual([chunks.price.id]);
      expect(ids(await index.search(next, keyword('monday')))).toEqual([]);
      await remove(next, { chunkIds: [chunks.price.id] });
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    test('dropping the old generation leaves the new one answering (7.6, "Generations")', async (setup) => {
      const { index, space, chunks, write, drop } = await setup();
      const next = { ...space, generation: 2 };
      await index.ensureSpace(next);
      await write(space, [chunks.price]);
      await write(next, [{ ...chunks.price, vector: axis(7) }]);
      await drop(space);
      expect(await index.count(space)).toBe(0);
      expect(await index.search(space, keyword('cleaning'))).toEqual([]);
      expect(ids(await index.search(next, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    test('removes chunks by ID, ignoring IDs it does not hold (10.6)', async (setup) => {
      const { index, space, chunks, write, remove } = await setup();
      await write(space, all(chunks));
      await remove(space, { chunkIds: [chunks.price.id, `${chunks.price.id}_missing`] });
      expect(await index.count(space)).toBe(3);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([]);
    });

    test('removes every chunk of a document and nothing else (7.7, deletion step 2)', async (setup) => {
      const { index, space, chunks, write, remove } = await setup();
      await write(space, all(chunks));
      await remove(space, { docId: chunks.price.docId });
      expect(await index.count(space)).toBe(2);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([]);
      expect(ids(await index.search(space, keyword('monday')))).toEqual([]);
      expect(ids(await index.search(space, keyword('parking')))).toEqual([chunks.parking.id]);
    });

    test('remove is safe to run twice (7.7, "Every step can safely run twice")', async (setup) => {
      const { index, space, chunks, write, remove } = await setup();
      await write(space, all(chunks));
      await remove(space, { docId: chunks.price.docId });
      await remove(space, { docId: chunks.price.docId });
      expect(await index.count(space)).toBe(2);
    });

    test('dropSpace empties the space and leaves the others (7.6, organization purge)', async (setup) => {
      const { index, space, chunks, write, drop, newSpace } = await setup();
      const other = await newSpace();
      const theirs = library();
      await write(space, all(chunks));
      await write(other, [theirs.parking]);
      await drop(space);
      expect(await index.count(space)).toBe(0);
      expect(await index.count(space, { docId: chunks.price.docId })).toBe(0);
      expect(
        await index.presentIds(
          space,
          all(chunks).map((chunk) => chunk.id),
        ),
      ).toEqual([]);
      expect(await index.search(space, keyword('parking'))).toEqual([]);
      expect(ids(await index.search(other, keyword('parking')))).toEqual([theirs.parking.id]);
    });

    test('dropSpace is safe to run twice, and the space can be made again (7.6)', async (setup) => {
      const { index, space, chunks, write, drop } = await setup();
      await write(space, [chunks.price]);
      await drop(space);
      await drop(space);
      await index.ensureSpace(space);
      expect(await index.count(space)).toBe(0);
      await write(space, [chunks.price]);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    test('a space dropped, or never made, takes a remove and counts 0 (7.7 deletion step 2, Q267)', async (setup) => {
      const { index, space, chunks, write, remove, drop, newSpace } = await setup();
      const other = await newSpace();
      const theirs = library();
      await write(space, all(chunks));
      await write(other, [theirs.price]);
      await drop(space);
      const neverMade = { ...space, generation: space.generation + 1 };
      for (const gone of [space, neverMade]) {
        await remove(gone, { docId: chunks.price.docId });
        await remove(gone, { chunkIds: [chunks.hours.id] });
        expect(await index.count(gone, { docId: chunks.price.docId })).toBe(0);
        expect(await index.count(gone)).toBe(0);
      }
      expect(ids(await index.search(other, keyword('cleaning')))).toEqual([theirs.price.id]);
    });

    test(
      'fails a search slower than its timeoutMs as a VendorError timeout (7.6, "Failover")',
      async (setup) => {
        const { index, space, chunks, write, driver } = await setup();
        const slowSearches = driverMethod(driver, 'slowSearches');
        await write(space, [chunks.price]);
        await slowSearches();
        const slow = index.search(space, keyword('cleaning', { timeoutMs: KNOWLEDGE_SEARCH.TIMEOUT_MS }));
        expect(await rejection(slow)).toEqual({ name: 'VendorError', kind: 'timeout', adapter: index.id });
      },
      'slow-searches',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (7.3; Q6)`,
        async (setup) => {
          const { index, space, driver } = await setup();
          const failNext = driverMethod(driver, 'failNext');
          await failNext(kind);
          expect(await rejection(index.search(space, keyword('cleaning', { timeoutMs: 1000 })))).toEqual({
            name: 'VendorError',
            kind,
            adapter: index.id,
          });
        },
        'failures',
      );
    }

    test(
      'answers again after a failed call: it keeps no failure (7.3)',
      async (setup) => {
        const { index, space, chunks, write, driver } = await setup();
        const failNext = driverMethod(driver, 'failNext');
        await write(space, [chunks.price]);
        await failNext('unavailable');
        expect(await rejection(index.search(space, keyword('cleaning')))).not.toBeNull();
        expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
      },
      'failures',
    );

    test('check resolves while the vendor answers (13.4; Q13)', async (setup) => {
      const { index } = await setup();
      expect(await index.check()).toBeUndefined();
    });

    test('check changes no space: it is read-only (13.4; Q13)', async (setup) => {
      const { index, space, chunks, write } = await setup();
      await write(space, all(chunks));
      await index.check();
      expect(await index.count(space)).toBe(4);
      expect(ids(await index.search(space, keyword('cleaning')))).toEqual([chunks.price.id]);
    });

    for (const kind of VENDOR_FAILURES) {
      test(
        `check reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (13.4; Q13)`,
        async (setup) => {
          const { index, driver } = await setup();
          const failNext = driverMethod(driver, 'failNext');
          await failNext(kind);
          expect(await rejection(index.check())).toEqual({ name: 'VendorError', kind, adapter: index.id });
        },
        'failures',
      );
    }

    test(
      'check resolves again once the vendor recovers: it keeps no failure (7.3, "one probe is allowed through")',
      async (setup) => {
        const { index, driver } = await setup();
        const failNext = driverMethod(driver, 'failNext');
        await failNext('unavailable');
        expect(await rejection(index.check())).not.toBeNull();
        expect(await index.check()).toBeUndefined();
      },
      'failures',
    );
  });
}

/** Four chunks with IDs of their own; each vector points along its own axis, so cosine picks exactly one. */
function chunksTagged(tag: string): Library {
  const chunk = (
    name: string,
    doc: string,
    text: string,
    along: number,
    lang = 'en',
    kind: IndexedChunk['kind'] = 'document',
  ): IndexedChunk => ({ id: `chk_${tag}_${name}`, docId: `doc_${tag}_${doc}`, text, vector: axis(along), lang, kind });
  return {
    price: chunk('price', 'prices', 'Teeth cleaning costs 120 dollars', 0),
    hours: chunk('hours', 'prices', 'Open Monday to Friday from nine to five', 1),
    prix: chunk('prix', 'prix', 'Le nettoyage des dents coûte 120 dollars', 2, 'fr'),
    parking: chunk('parking', 'faq', 'Parking is free behind the building', 3, 'en', 'faq'),
  };
}

function all(chunks: Library): IndexedChunk[] {
  return [chunks.price, chunks.hours, chunks.prix, chunks.parking];
}

/** A unit vector along one axis. */
function axis(n: number): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[n] = 1;
  return vector;
}

/**
 * A keyword query for the top KNOWLEDGE_SEARCH.TOP_K hits, as `searchKnowledge` asks (7.6, "Search"),
 * with time to spare for a live sandbox; `extra` overrides any of it.
 */
function keyword(text: string, extra: Partial<IndexQuery> = {}): IndexQuery {
  return { text, mode: 'keyword', topK: KNOWLEDGE_SEARCH.TOP_K, timeoutMs: 5000, ...extra };
}

function ids(hits: IndexHit[]): string[] {
  return hits.map((hit) => hit.chunkId);
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}
