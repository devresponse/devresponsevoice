// FakeKnowledgePurge against knowledgePurgeContract (7.7 "Organization purge"; QUESTIONS.md Q257),
// then the controls W1-API's purge tests read.

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeKnowledgePurge } from '../src/fakes/knowledge-purge.ts';
import { knowledgePurgeContract } from '../src/suites/knowledge-purge.ts';
import { VendorError } from '../src/vendors/errors.ts';

knowledgePurgeContract('FakeKnowledgePurge', {
  create: () => {
    const purge = new FakeKnowledgePurge();
    return { subject: purge, driver: purge };
  },
});

const SPACE = { orgId: 'org_a', generation: 1, fingerprint: 'embed-fake-1024-v1' };

describe('FakeKnowledgePurge controls', () => {
  it('records each dropSpaces call, failed ones included, and passes on the index error', async () => {
    const purge = new FakeKnowledgePurge();
    await purge.addSpace('turbopuffer', SPACE, 2);
    purge.failIndex('turbopuffer', true);
    let thrown: unknown = null;
    try {
      await purge.dropSpaces('org_a');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(VendorError);
    expect((thrown as VendorError).kind).toBe('unavailable');
    purge.failIndex('turbopuffer', false);
    await purge.dropSpaces('org_a');
    expect(purge.dropCalls).toEqual(['org_a', 'org_a']);
    expect(await purge.count('turbopuffer', SPACE)).toBe(0);
  });

  it('answers with one record per index, in the order first listed, timed by its clock', async () => {
    const purge = new FakeKnowledgePurge({ now: () => new Date('2026-12-09T05:00:00Z') });
    await purge.addSpace('kosha', SPACE, 1);
    await purge.addSpace('turbopuffer', SPACE, 1);
    await purge.addSpace('kosha', { ...SPACE, generation: 2 }, 1);
    await purge.addSpace('turbopuffer', { ...SPACE, orgId: 'org_b' }, 1);
    expect(await purge.dropSpaces('org_a')).toEqual([
      { store: 'search_index', adapter: 'kosha', counts: { index_spaces: 2 }, verified_at: '2026-12-09T05:00:00.000Z' },
      {
        store: 'search_index',
        adapter: 'turbopuffer',
        counts: { index_spaces: 1 },
        verified_at: '2026-12-09T05:00:00.000Z',
      },
    ]);
    expect(await purge.count('turbopuffer', { ...SPACE, orgId: 'org_b' })).toBe(1);
  });

  it('records afterPurge counts as given, and refuses a count that is not a whole number of rows', async () => {
    const purge = new FakeKnowledgePurge();
    await purge.afterPurge('org_a', { kb_vectors: 3 });
    expect(purge.afterPurgeCalls).toEqual([{ orgId: 'org_a', deleted: { kb_vectors: 3 } }]);
    for (const count of [-1, 1.5, Number.NaN]) {
      let thrown: unknown = null;
      try {
        await purge.afterPurge('org_a', { kb_vectors: count });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TypeError);
    }
    expect(purge.afterPurgeCalls).toHaveLength(1);
  });

  it('refuses an empty organization ID, a bug in the caller', async () => {
    const purge = new FakeKnowledgePurge();
    let thrown: unknown = null;
    try {
      await purge.dropSpaces('');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);
  });

  it('lists a space once however often it is added, and gives the index behind each ID', async () => {
    const purge = new FakeKnowledgePurge();
    await purge.addSpace('kosha', SPACE, 1);
    await purge.addSpace('kosha', SPACE, 2);
    expect(await purge.count('kosha', SPACE)).toBe(2);
    expect(purge.index('kosha').spaces()).toEqual([SPACE]);
    expect(purge.index('turbopuffer').id).toBe('turbopuffer');
  });
});
