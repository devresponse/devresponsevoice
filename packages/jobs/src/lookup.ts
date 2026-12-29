// The adapter lookup (design 7.2, 10.6; contracts AdapterLookup, QUESTIONS.md Q4): `adapterFor`,
// `adapter` and `adapters` over the `ops.vendor_bindings` rows, read with a 5-second cache.
//
// The interface is synchronous, because code asks for an adapter on every piece of work and must not
// wait on the database to do it. So the lookup holds a snapshot of every binding and refreshes it
// in the background: `start()` reads the bindings once, then again every BINDING_LOOKUP.CACHE_TTL_MS
// on a timer, so a switch reaches every process within one cache lifetime and one read. Each refresh
// is one read of the whole table, so the binding store is read at most once per 5 seconds, for every
// dependency at once. A lookup made when the snapshot is older than the cache lifetime (a timer that
// fell behind, a read that failed) starts a refresh, and answers from the snapshot meanwhile.
//
// A refresh that fails keeps the last snapshot, so calls go on with the bindings they had; a row that
// BindingSchema refuses, or whose active adapter this build doesn't code, keeps that dependency's
// last good binding (QUESTIONS.md Q3). Breakers and automatic switching are W1-FAIL's (7.3).

import {
  type AdapterLevel,
  type AdapterLookup,
  type AdapterOf,
  BINDING_LOOKUP,
  type Binding,
  BindingSchema,
  type CredentialBinding,
  type Dependency,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';

/**
 * Makes one coded adapter (7.4), bound as the lookup was asked: `{ orgId }`, `{ credential }`, or
 * undefined for the operator's default (7.5; CredentialBinding). Called on every lookup; it may
 * return a new instance or a shared one. The adapter's `id` must be the ID it is registered under.
 */
export type AdapterFactory<K extends Dependency> = (bind: CredentialBinding | undefined) => AdapterOf<K>;

/** The adapters this build codes (7.4): for each dependency, a factory per adapter ID. */
export type AdapterFactories = { readonly [K in Dependency]?: Readonly<Record<string, AdapterFactory<K>>> };

/** Where the bindings are read from: `ops.vendor_bindings` in production (bindingStore), memory in tests. */
export interface BindingStore {
  /** Every binding, one per dependency, in one read. Rows are returned as stored, not yet checked. */
  readAll(): Promise<readonly unknown[]>;
}

/** The `ops.vendor_bindings` table (8, 7.2) as a BindingStore, read as the platform (`withPlatform`). */
export function bindingStore(db: Kysely<VoiceDatabase>): BindingStore {
  return {
    readAll: () =>
      withPlatform(db, (tx) =>
        inModule(tx, 'ops', async (trx) => {
          const rows = await trx.selectFrom('ops.vendor_bindings').selectAll().execute();
          return rows.map((row) => ({
            dependency: row.dependency,
            order: row.adapter_order,
            levels: row.levels,
            mode: row.mode,
            active: row.active,
            switchedAt: row.switched_at,
            switchedBy: row.switched_by,
            reason: row.reason,
          }));
        }),
      ),
  };
}

export interface AdapterLookupOptions {
  store: BindingStore;
  adapters: AdapterFactories;
  /** The clock the cache lifetime is measured on, in milliseconds. Default `Date.now`. */
  now?: () => number;
  /** Where refusals and failed reads are logged. Default: nowhere. */
  logger?: Logger;
}

interface Snapshot {
  bindings: ReadonlyMap<Dependency, Binding>;
  /** When the store was read, on the lookup's clock. */
  readAt: number;
}

/**
 * `adapterFor` (10.6, F5). Build one per process with `createAdapterLookup`, call `start()` before
 * the first lookup and `stop()` on shutdown.
 */
export class BindingAdapterLookup implements AdapterLookup {
  readonly #store: BindingStore;
  readonly #factories: AdapterFactories;
  readonly #now: () => number;
  readonly #logger: Logger | undefined;
  #snapshot: Snapshot | null = null;
  #inFlight: Promise<void> | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  /** When the last read started, on the lookup's clock: a failing store is retried once per cache lifetime. */
  #attemptAt: number | null = null;

  constructor(options: AdapterLookupOptions) {
    this.#store = options.store;
    this.#factories = options.adapters;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger;
  }

  /**
   * Reads the bindings, then keeps refreshing them every BINDING_LOOKUP.CACHE_TTL_MS. Rejects when the
   * first read fails: a process with no bindings can't serve any work.
   */
  async start(): Promise<void> {
    await this.refresh({ rethrow: true });
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      void this.refresh();
    }, BINDING_LOOKUP.CACHE_TTL_MS);
    // The timer alone never keeps a process alive.
    if (typeof this.#timer === 'object' && 'unref' in this.#timer) this.#timer.unref();
  }

  /** Stops the refresh timer. Lookups keep answering from the last snapshot. */
  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /**
   * Reads the store now, unless a read is already running, which it joins. On failure the last
   * snapshot stays; the error is logged, and rethrown when asked.
   */
  refresh(options: { rethrow?: boolean } = {}): Promise<void> {
    if (this.#inFlight === null) {
      this.#attemptAt = this.#now();
      this.#inFlight = this.#read().finally(() => {
        this.#inFlight = null;
      });
    }
    const running = this.#inFlight;
    return options.rethrow === true
      ? running
      : running.catch((error: unknown) => {
          this.#logger?.error('vendor bindings read failed; keeping the last bindings', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
  }

  /**
   * Reads the store when the last read started at least BINDING_LOOKUP.CACHE_TTL_MS ago, or never ran,
   * so a store that fails is tried once per cache lifetime, not on every lookup.
   */
  refreshIfDue(): Promise<void> {
    return this.#due() ? this.refresh() : Promise.resolve();
  }

  /** When the snapshot was read, on the lookup's clock; null before the first read. */
  get readAt(): number | null {
    return this.#snapshot?.readAt ?? null;
  }

  adapterFor<K extends Dependency>(dependency: K, bind?: CredentialBinding): AdapterOf<K> {
    const binding = this.#binding(dependency);
    return this.#make(dependency, binding.active, bind);
  }

  adapter<K extends Dependency>(dependency: K, id: string, bind?: CredentialBinding): AdapterOf<K> | null {
    return this.#factory(dependency, id) === undefined ? null : this.#make(dependency, id, bind);
  }

  adapters<K extends Dependency>(
    dependency: K,
    bind?: CredentialBinding,
  ): Array<{ id: string; level: AdapterLevel; adapter: AdapterOf<K> }> {
    const binding = this.#binding(dependency);
    const listed: Array<{ id: string; level: AdapterLevel; adapter: AdapterOf<K> }> = [];
    for (const id of binding.order) {
      // Only coded adapters are listed (10.6 "every coded adapter"); the binding may name one a
      // newer build codes, during a rollout.
      if (this.#factory(dependency, id) === undefined) continue;
      listed.push({ id, level: binding.levels[id] ?? 'coded', adapter: this.#make(dependency, id, bind) });
    }
    return listed;
  }

  #due(): boolean {
    return this.#attemptAt === null || this.#now() - this.#attemptAt >= BINDING_LOOKUP.CACHE_TTL_MS;
  }

  async #read(): Promise<void> {
    const rows = await this.#store.readAll();
    const readAt = this.#now();
    const previous = this.#snapshot?.bindings;
    const next = new Map<Dependency, Binding>();
    for (const row of rows) {
      const parsed = BindingSchema.safeParse(row);
      if (!parsed.success) {
        this.#logger?.error('vendor binding refused; keeping the last good one', {
          dependency: describeDependency(row),
          issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        });
        continue;
      }
      const binding = parsed.data;
      if (this.#factory(binding.dependency, binding.active) === undefined) {
        this.#logger?.error(
          'vendor binding names an active adapter this build does not code; keeping the last good one',
          {
            dependency: binding.dependency,
            active: binding.active,
          },
        );
        continue;
      }
      next.set(binding.dependency, binding);
    }
    // A dependency whose row was refused keeps its last good binding.
    if (previous !== undefined) {
      for (const [dependency, binding] of previous) {
        if (!next.has(dependency) && rows.some((row) => describeDependency(row) === dependency)) {
          next.set(dependency, binding);
        }
      }
    }
    this.#snapshot = { bindings: next, readAt };
  }

  #binding(dependency: Dependency): Binding {
    if (this.#due()) void this.refresh();
    const snapshot = this.#snapshot;
    if (snapshot === null) {
      throw new Error('the adapter lookup has not read the vendor bindings yet: await start() first');
    }
    const binding = snapshot.bindings.get(dependency);
    if (binding === undefined) throw new Error(`no vendor binding for ${dependency}`);
    return binding;
  }

  #factory<K extends Dependency>(dependency: K, id: string): AdapterFactory<K> | undefined {
    const table = this.#factories[dependency] as Readonly<Record<string, AdapterFactory<K>>> | undefined;
    if (table === undefined || !Object.hasOwn(table, id)) return undefined;
    return table[id];
  }

  #make<K extends Dependency>(dependency: K, id: string, bind: CredentialBinding | undefined): AdapterOf<K> {
    const factory = this.#factory(dependency, id);
    if (factory === undefined) throw new Error(`no ${dependency} adapter ${id} is coded`);
    const adapter = factory(bind);
    if (adapter.id !== id) {
      throw new Error(`the factory of ${dependency} adapter ${id} made an adapter with id ${adapter.id}`);
    }
    return adapter;
  }
}

function describeDependency(row: unknown): string | null {
  if (typeof row !== 'object' || row === null || !('dependency' in row)) return null;
  const dependency = (row as { dependency: unknown }).dependency;
  return typeof dependency === 'string' ? dependency : null;
}

/** A lookup over the given store and adapters. Call `start()` on it before the first lookup. */
export function createAdapterLookup(options: AdapterLookupOptions): BindingAdapterLookup {
  return new BindingAdapterLookup(options);
}
