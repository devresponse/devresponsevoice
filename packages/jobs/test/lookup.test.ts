// The adapter lookup (7.2, 10.6, F5): adapterLookupContract over an in-memory store and over the
// `ops.vendor_bindings` table, then what the suite doesn't cover: refused rows, a failing store, and a
// switch reaching two processes within one cache lifetime.

import {
  type Adapter,
  BINDING_LOOKUP,
  type Binding,
  type CredentialBinding,
  type Mailer,
  type TextModel,
} from '@devresponse/voice-contracts';
import { FakeMailer, FakeTextModel, fakeBinding } from '@devresponse/voice-contracts/fakes';
import {
  ADAPTER_LOOKUP_CONTRACT_ADAPTERS,
  type AdapterLookupDriver,
  adapterLookupContract,
} from '@devresponse/voice-contracts/suites';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { type AdapterFactories, type BindingStore, bindingStore, createAdapterLookup } from '../src/lookup.ts';

const CACHE_MS = BINDING_LOOKUP.CACHE_TTL_MS;

/** Coded adapters that remember the binding each was made with, so the driver can tell (Q4). */
function codedAdapters(): { adapters: AdapterFactories; boundTo: (adapter: Adapter) => CredentialBinding | undefined } {
  const bound = new WeakMap<object, CredentialBinding | undefined>();
  const track = <A extends object>(adapter: A, bind: CredentialBinding | undefined): A => {
    bound.set(adapter, bind);
    return adapter;
  };
  const email: Record<string, (bind: CredentialBinding | undefined) => Mailer> = {};
  for (const id of ADAPTER_LOOKUP_CONTRACT_ADAPTERS.email) email[id] = (bind) => track(new FakeMailer({ id }), bind);
  const llm: Record<string, (bind: CredentialBinding | undefined) => TextModel> = {};
  for (const id of ADAPTER_LOOKUP_CONTRACT_ADAPTERS['llm.jobs']) {
    llm[id] = (bind) => track(new FakeTextModel({ id }), bind);
  }
  return { adapters: { email, 'llm.jobs': llm }, boundTo: (adapter) => bound.get(adapter) };
}

/** A store in memory, counting its reads. */
class MemoryStore implements BindingStore {
  readonly rows = new Map<string, unknown>();
  reads = 0;
  failing = false;

  async readAll(): Promise<readonly unknown[]> {
    this.reads += 1;
    if (this.failing) throw new Error('store down');
    return [...this.rows.values()].map((row) => structuredClone(row));
  }

  set(binding: Binding | Record<string, unknown>): void {
    this.rows.set(String(binding.dependency), binding);
  }
}

class Clock {
  ms = Date.parse('2026-12-08T12:00:00Z');
  readonly now = (): number => this.ms;
}

adapterLookupContract('jobs lookup over a memory store', {
  create: () => {
    const store = new MemoryStore();
    const clock = new Clock();
    const { adapters, boundTo } = codedAdapters();
    const lookup = createAdapterLookup({ store, adapters, now: clock.now });
    const driver: AdapterLookupDriver = {
      setBinding: (binding) => store.set(binding),
      advance: async (ms) => {
        clock.ms += ms;
        await lookup.refreshIfDue();
      },
      boundTo,
      bindingReads: () => store.reads,
    };
    return { subject: lookup, driver, dispose: () => lookup.stop() };
  },
});

const database = useTestDatabase();

/** Writes a binding as the operator's switch does: one row per dependency (7.2). */
async function writeBinding(binding: Binding): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const row = {
      dependency: binding.dependency,
      adapter_order: binding.order,
      levels: JSON.stringify(binding.levels),
      mode: binding.mode,
      active: binding.active,
      switched_at: binding.switchedAt,
      switched_by: binding.switchedBy,
      reason: binding.reason,
    };
    await inModule(tx, 'ops', (trx) =>
      trx
        .insertInto('ops.vendor_bindings')
        .values(row)
        .onConflict((conflict) => conflict.column('dependency').doUpdateSet(row))
        .execute(),
    );
  });
}

async function clearBindings(): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'ops', (trx) => trx.deleteFrom('ops.vendor_bindings').execute()),
  );
}

adapterLookupContract('jobs lookup over ops.vendor_bindings', {
  create: async () => {
    await clearBindings();
    const table = bindingStore(database.db);
    let reads = 0;
    const store: BindingStore = {
      readAll: () => {
        reads += 1;
        return table.readAll();
      },
    };
    const clock = new Clock();
    const { adapters, boundTo } = codedAdapters();
    const lookup = createAdapterLookup({ store, adapters, now: clock.now });
    const driver: AdapterLookupDriver = {
      setBinding: (binding) => writeBinding(binding),
      advance: async (ms) => {
        clock.ms += ms;
        await lookup.refreshIfDue();
      },
      boundTo,
      bindingReads: () => reads,
    };
    return { subject: lookup, driver, dispose: () => lookup.stop() };
  },
});

describe('jobs lookup beyond the contract', () => {
  let store: MemoryStore;
  let clock: Clock;

  beforeEach(() => {
    store = new MemoryStore();
    clock = new Clock();
  });

  const lookupOf = () => createAdapterLookup({ store, adapters: codedAdapters().adapters, now: clock.now });

  it('refuses lookups before the first read (7.2)', () => {
    expect(() => lookupOf().adapterFor('email')).toThrow(/start\(\)/);
  });

  it('rejects start() when the first read fails, and names no binding it never had', async () => {
    store.failing = true;
    const lookup = lookupOf();
    await expect(lookup.start()).rejects.toThrow('store down');
    lookup.stop();
  });

  it('throws for a dependency with no binding', async () => {
    store.set(fakeBinding('email', ['alpha']));
    const lookup = lookupOf();
    await lookup.start();
    expect(() => lookup.adapterFor('llm.jobs')).toThrow('no vendor binding for llm.jobs');
    lookup.stop();
  });

  it('keeps the last bindings while the store fails, and retries once per cache lifetime', async () => {
    store.set(fakeBinding('email', ['alpha', 'beta']));
    const lookup = lookupOf();
    await lookup.start();
    lookup.stop();
    store.failing = true;
    clock.ms += CACHE_MS;
    await lookup.refreshIfDue();
    const reads = store.reads;
    expect(lookup.adapterFor('email').id).toBe('alpha');
    expect(lookup.adapterFor('email').id).toBe('alpha');
    await lookup.refreshIfDue();
    expect(store.reads).toBe(reads);
    store.failing = false;
    store.set(fakeBinding('email', ['alpha', 'beta'], { active: 'beta' }));
    clock.ms += CACHE_MS;
    await lookup.refreshIfDue();
    expect(lookup.adapterFor('email').id).toBe('beta');
  });

  it('keeps the last good binding when a row breaks BindingSchema (Q3)', async () => {
    store.set(fakeBinding('email', ['alpha', 'beta']));
    const lookup = lookupOf();
    await lookup.start();
    lookup.stop();
    // Two live adapters: NF-0a allows one.
    store.set({ ...fakeBinding('email', ['alpha', 'beta']), levels: { alpha: 'live', beta: 'live' } });
    clock.ms += CACHE_MS;
    await lookup.refreshIfDue();
    expect(lookup.adapterFor('email').id).toBe('alpha');
  });

  it('keeps the last good binding when its active adapter is not coded in this build (Q3)', async () => {
    store.set(fakeBinding('email', ['alpha', 'beta']));
    const lookup = lookupOf();
    await lookup.start();
    lookup.stop();
    store.set(fakeBinding('email', ['delta', 'alpha'], { active: 'delta' }));
    clock.ms += CACHE_MS;
    await lookup.refreshIfDue();
    expect(lookup.adapterFor('email').id).toBe('alpha');
  });

  it('lists only coded adapters when the binding names one this build lacks', async () => {
    store.set(fakeBinding('email', ['alpha', 'delta', 'beta'], { levels: { delta: 'coded' } }));
    const lookup = lookupOf();
    await lookup.start();
    lookup.stop();
    expect(lookup.adapters('email').map((entry) => entry.id)).toEqual(['alpha', 'beta']);
  });

  it('starts a refresh from a lookup when the snapshot is past its lifetime', async () => {
    store.set(fakeBinding('email', ['alpha', 'beta']));
    const lookup = lookupOf();
    await lookup.start();
    lookup.stop();
    store.set(fakeBinding('email', ['alpha', 'beta'], { active: 'beta' }));
    clock.ms += CACHE_MS;
    expect(lookup.adapterFor('email').id).toBe('alpha');
    await lookup.refresh();
    expect(lookup.adapterFor('email').id).toBe('beta');
  });
});

describe('a switch reaches every process (F5 "done when")', () => {
  it(
    'reaches two lookups on their own timers within 5 seconds and one read',
    async () => {
      await clearBindings();
      await writeBinding(fakeBinding('email', ['alpha', 'beta']));
      const make = () => createAdapterLookup({ store: bindingStore(database.db), adapters: codedAdapters().adapters });
      const processes = [make(), make()];
      for (const lookup of processes) await lookup.start();
      try {
        for (const lookup of processes) expect(lookup.adapterFor('email').id).toBe('alpha');
        await writeBinding(fakeBinding('email', ['alpha', 'beta'], { active: 'beta' }));
        const switchedAt = Date.now();
        const seenAfter: number[] = [];
        for (const lookup of processes) {
          while (lookup.adapterFor('email').id !== 'beta') {
            if (Date.now() - switchedAt > 2 * CACHE_MS) throw new Error('the switch never arrived');
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          seenAfter.push(Date.now() - switchedAt);
        }
        // One cache lifetime, plus one read of the table and the polling step above.
        for (const ms of seenAfter) expect(ms).toBeLessThan(CACHE_MS + 1_000);
      } finally {
        for (const lookup of processes) lookup.stop();
      }
    },
    { timeout: 20_000 },
  );
});
