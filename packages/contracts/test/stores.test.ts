// storesThatMayHold (src/vendors/blob-store.ts; QUESTIONS.md Q268): the stores a read that tries both,
// a deletion in every store and the storage reconciler reach, over FakeAdapterLookup.

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeAdapterLookup, fakeBinding } from '../src/fakes/adapter-lookup.ts';
import { FakeBlobStore } from '../src/fakes/blob-store.ts';
import { storesThatMayHold } from '../src/vendors/blob-store.ts';
import type { AdapterLevel } from '../src/vendors/dependency.ts';

const r2 = new FakeBlobStore({ id: 'r2' });
const s3 = new FakeBlobStore({ id: 's3' });

function lookup(levels: Record<string, AdapterLevel>, active = 'r2'): FakeAdapterLookup {
  return new FakeAdapterLookup({
    bindings: [fakeBinding('storage', ['r2', 's3'], { active, levels })],
    adapters: { storage: { r2: () => r2, s3: () => s3 } },
  });
}

function listed(stores: ReturnType<typeof storesThatMayHold>): string[] {
  return stores.map((store) => `${store.id}:${store.level}`);
}

describe('storesThatMayHold (Q268)', () => {
  it('leaves out a Coded store, which never held an object and has no settings', () => {
    const stores = storesThatMayHold(lookup({ r2: 'live', s3: 'coded' }));
    expect(listed(stores)).toEqual(['r2:live']);
    expect(stores[0]?.adapter).toBe(r2);
  });

  it('keeps a Ready store, which may hold what it took while it was live, in the binding order', () => {
    expect(listed(storesThatMayHold(lookup({ r2: 'live', s3: 'ready' })))).toEqual(['r2:live', 's3:ready']);
    expect(listed(storesThatMayHold(lookup({ r2: 'ready', s3: 'live' }, 's3')))).toEqual(['r2:ready', 's3:live']);
  });

  it('keeps the store a switch left behind', () => {
    const switched = lookup({ r2: 'live', s3: 'ready' });
    switched.switchTo('storage', 's3', { by: 'operator', reason: null });
    expect(listed(storesThatMayHold(switched))).toEqual(['r2:ready', 's3:live']);
  });
});
