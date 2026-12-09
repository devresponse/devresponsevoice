// Fakes of the adapter lookup, health samples, breakers and failover (7.2, 7.3, 10.6): what code under
// test receives in place of F5's `adapterFor` and W1-FAIL's `withFailover`, `HealthRecorder` and
// `BreakerState`. They are not vendor fakes, so phase 0 doesn't replace them. In memory and
// deterministic: no timers, and a clock option (`now`) wherever time matters.
//
// - FakeAdapterLookup: bindings and coded adapters, with 7.2's 5-second cache.
// - FakeHealthRecorder: vendor_health samples and the breakers per adapter and account (7.3), with
//   the automatic switch of the platform account. It is also the BreakerState W1-CRED reads.
// - FakeFailover: `withFailover` over a lookup, a recorder and a credential resolver.
// Wire them in this order, so the credential resolver can read the recorder's breakers:
//
//   const lookup = new FakeAdapterLookup({ bindings, adapters, now });
//   const recorder = new FakeHealthRecorder({ lookup, now });
//   const credentials = new FakeCredentialResolver({ breakers: recorder, now });
//   const failover = new FakeFailover({ lookup, recorder, credentials, now });

import type { CredentialId } from '../common.ts';
import { BINDING_LOOKUP, BREAKER_RULE } from '../constants.ts';
import { type CredentialResolver, type Vendor, VendorSchema } from '../vendors/credentials.ts';
import {
  type Adapter,
  type AdapterLevel,
  type AdapterLookup,
  type AdapterOf,
  autoSwitchCandidates,
  type Binding,
  type BindingMode,
  BindingSchema,
  type BreakerState,
  type CredentialBinding,
  type Dependency,
  DependencySchema,
  type Failover,
  type FailoverOptions,
  type HealthAccount,
  type HealthRecorder,
  type HealthSample,
  healthAccountOf,
  MANUAL_ONLY_DEPENDENCIES,
} from '../vendors/dependency.ts';
import { countsTowardBreaker, isVendorError, VendorError, type VendorFailureKind } from '../vendors/errors.ts';

/** Where the fakes' default clock stands still. */
const FAKE_PLATFORM_EPOCH_MS = Date.UTC(2026, 0, 1);
const stoppedClock = (): Date => new Date(FAKE_PLATFORM_EPOCH_MS);

// The adapter lookup (7.2) ---------------------------------------------------------------------------

/**
 * Makes one coded adapter (7.4), bound as the lookup was asked: `{ orgId }`, `{ credential }`, or
 * undefined for the operator's default (7.5, CredentialBinding). The lookup calls it on every lookup;
 * it may return a new instance each time or a shared one. The adapter's `id` must be the ID the
 * factory is registered under.
 */
export type FakeAdapterFactory<K extends Dependency> = (bind: CredentialBinding | undefined) => AdapterOf<K>;

/** The coded adapters (7.4): for each dependency, a factory per adapter ID. */
export type FakeAdapterFactories = { readonly [K in Dependency]?: Readonly<Record<string, FakeAdapterFactory<K>>> };

/** How a FakeAdapterLookup is built: the `vendor_bindings` rows and the coded adapters (7.2, 7.4). */
export interface FakeAdapterLookupOptions {
  /**
   * The `vendor_bindings` rows (7.2), at most one per dependency. Each is checked with BindingSchema,
   * and every adapter in its order must be coded (have a factory).
   */
  bindings: readonly Binding[];
  /** The coded adapters (7.4). */
  adapters: FakeAdapterFactories;
  /** The clock of the 5-second binding cache (7.2). Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

/** One lookup the code under test made (10.6, Q4): a test control's answer. */
export interface FakeAdapterLookupRecord {
  method: 'adapterFor' | 'adapter' | 'adapters';
  dependency: Dependency;
  /** `adapterFor`: the active adapter it returned. `adapter`: the ID asked for. `adapters`: null. */
  id: string | null;
  /** How the adapters were bound (7.5); undefined for the operator's default. */
  bind: CredentialBinding | undefined;
  at: Date;
}

/**
 * A valid binding for tests (7.2): `active` (default: the first in `order`) is live and the others
 * are ready, unless `levels` says otherwise; mode `auto` unless `mode` says otherwise, and `manual` for
 * a dependency only an operator switches (MANUAL_ONLY_DEPENDENCIES: `carrier.numbers` and `payments`, 7.1); never
 * switched. Checked with BindingSchema, so inconsistent levels, or `auto` for a manual-only
 * dependency, throw.
 */
export function fakeBinding(
  dependency: Dependency,
  order: readonly string[],
  options: { active?: string; mode?: BindingMode; levels?: Readonly<Record<string, AdapterLevel>> } = {},
): Binding {
  const active = options.active ?? order[0] ?? '';
  const levels: Record<string, AdapterLevel> = {};
  for (const id of order) levels[id] = options.levels?.[id] ?? (id === active ? 'live' : 'ready');
  return BindingSchema.parse({
    dependency,
    order: [...order],
    levels,
    mode: options.mode ?? (MANUAL_ONLY_DEPENDENCIES.includes(dependency) ? 'manual' : 'auto'),
    active,
    switchedAt: null,
    switchedBy: null,
    reason: null,
  });
}

/**
 * `adapterFor` (10.6, F5) over in-memory bindings and adapter factories. `adapterFor` and `adapters`
 * read a dependency's binding through a cache that keeps each copy for `BINDING_LOOKUP.CACHE_TTL_MS`
 * (7.2), measured on the clock: a switch reaches a lookup once that lookup's cached copy has expired.
 * `adapter(dependency, id)` reads no binding: it returns the coded adapter with that ID, or null.
 * `adapters` lists the binding's adapters in its order with their levels. Every adapter is made by
 * its factory with the CredentialBinding the lookup was given (Q4). Every binding is checked with
 * BindingSchema, so `carrier.numbers` and `payments` are never in `auto` mode
 * (MANUAL_ONLY_DEPENDENCIES, 7.1).
 *
 * Test controls: `setBinding`, `switchTo`, `binding`, `lookups`, `bindingReads`, `boundTo`.
 */
export class FakeAdapterLookup implements AdapterLookup {
  readonly #factories: FakeAdapterFactories;
  readonly #now: () => Date;
  readonly #stored = new Map<Dependency, Binding>();
  readonly #cache = new Map<Dependency, { binding: Binding; readAt: number }>();
  readonly #lookups: FakeAdapterLookupRecord[] = [];
  readonly #bound = new WeakMap<object, CredentialBinding | undefined>();
  #reads = 0;

  constructor(options: FakeAdapterLookupOptions) {
    this.#factories = options.adapters;
    this.#now = options.now ?? stoppedClock;
    for (const binding of options.bindings) {
      const checked = this.#checked(binding);
      if (this.#stored.has(checked.dependency)) throw new Error(`two bindings for ${checked.dependency}`);
      this.#stored.set(checked.dependency, checked);
    }
  }

  /** The binding's active adapter, read through the 5-second cache (7.2). Throws when the dependency has no binding. */
  adapterFor<K extends Dependency>(dependency: K, bind?: CredentialBinding): AdapterOf<K> {
    const binding = this.#read(dependency);
    this.#log('adapterFor', dependency, binding.active, bind);
    return this.#make(dependency, binding.active, bind);
  }

  /** The coded adapter with this ID, active or not, in the binding or not; null when none is coded (Q4). */
  adapter<K extends Dependency>(dependency: K, id: string, bind?: CredentialBinding): AdapterOf<K> | null {
    this.#log('adapter', dependency, id, bind);
    return this.#factory(dependency, id) === undefined ? null : this.#make(dependency, id, bind);
  }

  /** The binding's adapters in its order, with their levels (7.2, 7.4), read through the cache. */
  adapters<K extends Dependency>(
    dependency: K,
    bind?: CredentialBinding,
  ): Array<{ id: string; level: AdapterLevel; adapter: AdapterOf<K> }> {
    const binding = this.#read(dependency);
    this.#log('adapters', dependency, null, bind);
    return binding.order.map((id) => ({
      id,
      level: binding.levels[id] ?? 'coded',
      adapter: this.#make(dependency, id, bind),
    }));
  }

  /**
   * Test control: writes the binding (7.2), as `drv ops failover` or an automatic switch does. It is
   * checked like the constructor's. Lookups see it once their cached copy has expired.
   */
  setBinding(binding: Binding): void {
    const checked = this.#checked(binding);
    this.#stored.set(checked.dependency, checked);
  }

  /**
   * Test control: switches new work to the adapter `id`, which must be in the binding's order (7.2,
   * 7.3). It becomes the active and only live adapter; the one it replaces becomes ready. `by` is a
   * kit user ID or `auto`, as `switched_by` holds it. Returns the binding written.
   */
  switchTo(dependency: Dependency, id: string, audit: { by: string; reason: string | null }): Binding {
    const current = this.binding(dependency);
    if (!current.order.includes(id)) throw new Error(`${id} is not in the ${dependency} binding's order`);
    const levels = { ...current.levels };
    if (current.active !== id) levels[current.active] = 'ready';
    levels[id] = 'live';
    const switched: Binding = {
      ...current,
      levels,
      active: id,
      switchedAt: this.#now(),
      switchedBy: audit.by,
      reason: audit.reason,
    };
    this.setBinding(switched);
    return this.binding(dependency);
  }

  /** Test control: the binding as stored now, which lookups may not have read yet. Throws when there is none. */
  binding(dependency: Dependency): Binding {
    const stored = this.#stored.get(dependency);
    if (stored === undefined) throw new Error(`no binding for ${dependency}`);
    return copyBinding(stored);
  }

  /** Test control: every lookup made, oldest first. */
  get lookups(): FakeAdapterLookupRecord[] {
    return this.#lookups.map((record) => ({ ...record, at: new Date(record.at) }));
  }

  /** Test control: how many times the binding store was read; at most once per dependency per 5 seconds (7.2). */
  get bindingReads(): number {
    return this.#reads;
  }

  /**
   * Test control: the CredentialBinding the adapter was last made with by this lookup (7.5);
   * undefined for the operator's default or an adapter this lookup never returned.
   */
  boundTo(adapter: object): CredentialBinding | undefined {
    return this.#bound.get(adapter);
  }

  #read(dependency: Dependency): Binding {
    const now = this.#now().getTime();
    const cached = this.#cache.get(dependency);
    if (cached !== undefined && now - cached.readAt < BINDING_LOOKUP.CACHE_TTL_MS) return cached.binding;
    const stored = this.#stored.get(dependency);
    if (stored === undefined) throw new Error(`no binding for ${dependency}`);
    this.#reads += 1;
    this.#cache.set(dependency, { binding: stored, readAt: now });
    return stored;
  }

  #factory<K extends Dependency>(dependency: K, id: string): FakeAdapterFactory<K> | undefined {
    const table = this.#factories[dependency];
    if (table === undefined || !Object.hasOwn(table, id)) return undefined;
    return table[id];
  }

  #make<K extends Dependency>(dependency: K, id: string, bind: CredentialBinding | undefined): AdapterOf<K> {
    const factory = this.#factory(dependency, id);
    if (factory === undefined) throw new Error(`no ${dependency} adapter ${id} is coded`);
    const adapter = factory(bind);
    if (adapter.id !== id)
      throw new Error(`the factory of ${dependency} adapter ${id} made an adapter with id ${adapter.id}`);
    this.#bound.set(adapter, bind);
    return adapter;
  }

  #checked(binding: Binding): Binding {
    const parsed = copyBinding(BindingSchema.parse(binding));
    for (const id of parsed.order) {
      if (this.#factory(parsed.dependency, id) === undefined) {
        throw new Error(`the ${parsed.dependency} binding names ${id}, which is not coded`);
      }
    }
    return parsed;
  }

  #log(method: FakeAdapterLookupRecord['method'], dependency: Dependency, id: string | null, bind?: CredentialBinding) {
    this.#lookups.push({ method, dependency, id, bind, at: this.#now() });
  }
}

function copyBinding(binding: Binding): Binding {
  return {
    ...binding,
    order: [...binding.order],
    levels: { ...binding.levels },
    switchedAt: binding.switchedAt === null ? null : new Date(binding.switchedAt),
  };
}

// Health samples and breakers (7.3) -------------------------------------------------------------------

/** Where a breaker stands (7.3). `half_open`: OPEN_MS has passed, and probes decide whether it closes. */
export type FakeBreakerStatus = 'closed' | 'open' | 'half_open';

/** What the capacity check before an automatic switch is asked (7.3). */
export interface FakeFailoverCapacityCheck {
  dependency: Dependency;
  /** The active adapter whose platform breaker opened. */
  from: string;
  /** The Ready adapter new work would move to. */
  to: string;
}

/** A breaker that opened (7.3; 13.4 "Vendor signals: breaker openings"). */
export interface FakeBreakerOpening {
  dependency: Dependency;
  adapter: string;
  account: HealthAccount;
  at: Date;
}

/**
 * What happened when the platform account's breaker opened on a dependency's active adapter (7.3):
 * new work moved (`switched`), or it didn't and the operator is paged: the binding is in manual mode,
 * no later adapter in its order is Ready with a closed breaker, or the capacity check failed.
 */
export interface FakeSwitchDecision {
  dependency: Dependency;
  from: string;
  /** The adapter new work moved to; null when it didn't move. */
  to: string | null;
  outcome: 'switched' | 'manual_mode' | 'no_ready_adapter' | 'no_capacity';
  at: Date;
}

/** How a FakeHealthRecorder is built (7.3). */
export interface FakeHealthRecorderOptions {
  /** The bindings an automatic switch writes (7.3). Without it, breakers open but nothing switches. */
  lookup?: FakeAdapterLookup;
  /** The clock of breaker periods. Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
  /**
   * The capacity check before an automatic switch: W1-FAIL checks that the calls at once fit the
   * fallback's known limit with `VENDOR_SWITCHING.AUTO_SWITCH_HEADROOM_RATIO` headroom (7.3). Default:
   * it passes.
   */
  capacityFits?: boolean | ((check: FakeFailoverCapacityCheck) => boolean);
}

interface BreakerRecord {
  /** Attempts in the last WINDOW_MS while closed: when, and whether it was a vendor-side failure. */
  window: Array<{ at: number; failed: boolean }>;
  /** When it opened, in ms; null while closed. */
  openedAt: number | null;
  /** When each probe now in flight was let through; a probe with no outcome for OPEN_MS frees its place. */
  probes: number[];
  /** Probe samples in a row that failed in a way that counts, on the platform account (review item 63). */
  failedProbesInARow: number;
}

type BreakerGate = 'pass' | 'probe' | 'refuse';

/** How FakeFailover reaches its recorder's platform breakers, outside the recorder's public API. */
interface PlatformGate {
  admit(dependency: Dependency, adapter: string): { gate: BreakerGate; at: number; retryAfterMs: number | undefined };
  release(dependency: Dependency, adapter: string, probeAt: number): void;
}

const platformGates = new WeakMap<FakeHealthRecorder, PlatformGate>();

/**
 * `vendor_health` and the breakers (7.3), in memory. Breakers are per account: the platform's default
 * account has one per dependency and adapter, and each organization account (one organization
 * credential) has one of its own, whatever adapter its samples came from. Every sample is an
 * attempt, probes included (13.4); it is a failure when its kind counts toward the breaker
 * (`countsTowardBreaker`), so 429s, refused credentials and our own mistakes never open one (Q6).
 *
 * BREAKER_RULE: at least MIN_FAILURE_RATIO failures over at least MIN_ATTEMPTS attempts within
 * WINDOW_MS opens it for OPEN_MS. Two more triggers: FAILED_PROBES_IN_A_ROW probe samples in a row
 * on the platform account that fail in a way that counts open its breaker, whatever the traffic (a
 * passing probe starts the count again; review item 63; Q195); and a `quota` failure on an
 * organization account opens that account's breaker at once, without the minimum volume, so its work
 * uses the default meanwhile; on the platform account `quota` follows the rule (VendorFailureKind
 * `quota`; Q6). Samples recorded
 * while it is open don't change it. After OPEN_MS it is half-open: PROBES_AFTER_OPEN calls are let
 * through (`orgAccountOpen` answers false to that many callers, and FakeFailover lets that many runs
 * through), and the first sample recorded on it after OPEN_MS decides, the probe's or another's: a
 * vendor-side failure opens it for another OPEN_MS, any other outcome closes it. A probe that reports
 * no outcome for OPEN_MS frees its place.
 *
 * When the platform account's breaker opens on a dependency's active adapter, and the binding's
 * mode is `auto`, new work moves to the first adapter an automatic switch may go to
 * (`autoSwitchCandidates`: a later one in the order, or on `search.index` Postgres wherever it stands,
 * 7.1; Q246) that is Ready with a closed breaker, if the capacity check passes (7.3); otherwise the
 * operator is paged (a
 * FakeSwitchDecision records why). An organization account's breaker never moves a binding, and
 * nothing here switches back: that is the operator's (7.3).
 *
 * Test controls: `samples`, `breakerStatus`, `openings`, `switchDecisions`, `setCapacityFits`, `trip`.
 */
export class FakeHealthRecorder implements HealthRecorder, BreakerState {
  readonly #lookup: FakeAdapterLookup | undefined;
  readonly #now: () => Date;
  #capacityFits: (check: FakeFailoverCapacityCheck) => boolean;
  readonly #samples: HealthSample[] = [];
  readonly #breakers = new Map<string, BreakerRecord>();
  readonly #openings: FakeBreakerOpening[] = [];
  readonly #decisions: FakeSwitchDecision[] = [];

  constructor(options: FakeHealthRecorderOptions = {}) {
    this.#lookup = options.lookup;
    this.#now = options.now ?? stoppedClock;
    this.#capacityFits = capacityCheck(options.capacityFits ?? true);
    platformGates.set(this, {
      admit: (dependency, adapter) => this.#admit(platformKey(dependency, adapter)),
      release: (dependency, adapter, probeAt) => this.#release(platformKey(dependency, adapter), probeAt),
    });
  }

  /** Records one outcome (7.3) and applies the breaker rule to its account. A failed sample must name its failure. */
  async record(sample: HealthSample): Promise<void> {
    const copy = checkedSample(sample);
    this.#samples.push(copy);
    const key = breakerKey(copy.dependency, copy.adapter, copy.account);
    const breaker = this.#breaker(key);
    const at = copy.at.getTime();
    const failed = !copy.ok && copy.failure !== undefined && countsTowardBreaker(copy.failure);
    if (breaker.openedAt !== null) {
      if (at - breaker.openedAt < BREAKER_RULE.OPEN_MS) return;
      breaker.probes = [];
      if (failed) this.#open(breaker, copy.dependency, copy.adapter, copy.account, at);
      else this.#close(breaker);
      return;
    }
    if (failed && copy.failure === 'quota' && copy.account.kind === 'org') {
      this.#open(breaker, copy.dependency, copy.adapter, copy.account, at);
      return;
    }
    if (copy.probe && copy.account.kind === 'default') {
      if (copy.ok) breaker.failedProbesInARow = 0;
      else if (failed) breaker.failedProbesInARow += 1;
      if (breaker.failedProbesInARow >= BREAKER_RULE.FAILED_PROBES_IN_A_ROW) {
        this.#open(breaker, copy.dependency, copy.adapter, copy.account, at);
        return;
      }
    }
    breaker.window = breaker.window.filter((attempt) => at - attempt.at < BREAKER_RULE.WINDOW_MS);
    breaker.window.push({ at, failed });
    const attempts = breaker.window.length;
    const failures = breaker.window.filter((attempt) => attempt.failed).length;
    if (attempts >= BREAKER_RULE.MIN_ATTEMPTS && failures >= BREAKER_RULE.MIN_FAILURE_RATIO * attempts) {
      this.#open(breaker, copy.dependency, copy.adapter, copy.account, at);
    }
  }

  /**
   * Whether the breaker on this organization credential's account is open (7.3, 7.5). Once OPEN_MS
   * has passed it answers false to PROBES_AFTER_OPEN callers, whose work is the probe, and true to
   * the others until a sample on the account decides.
   */
  async orgAccountOpen(credentialId: CredentialId): Promise<boolean> {
    return this.#admit(orgKey(credentialId)).gate === 'refuse';
  }

  /** Closed only while the account's breaker never opened or a sample closed it; takes no probe place. */
  async orgAccountClosed(credentialId: CredentialId): Promise<boolean> {
    const breaker = this.#breakers.get(orgKey(credentialId));
    return breaker === undefined || breaker.openedAt === null;
  }

  /** Test control: every sample recorded, oldest first. */
  get samples(): HealthSample[] {
    return this.#samples.map(copySample);
  }

  /**
   * Test control: the status of the breaker that `account` work on this adapter counts toward. An
   * organization account has one breaker whatever the adapter, so `dependency` and `adapter` only
   * matter for the default account.
   */
  breakerStatus(input: { dependency: Dependency; adapter: string; account: HealthAccount }): FakeBreakerStatus {
    const breaker = this.#breakers.get(breakerKey(input.dependency, input.adapter, input.account));
    if (breaker === undefined || breaker.openedAt === null) return 'closed';
    return this.#now().getTime() - breaker.openedAt < BREAKER_RULE.OPEN_MS ? 'open' : 'half_open';
  }

  /** Test control: every breaker that opened, oldest first. */
  get openings(): FakeBreakerOpening[] {
    return this.#openings.map((opening) => ({ ...opening, account: { ...opening.account }, at: new Date(opening.at) }));
  }

  /** Test control: what each opening of a platform breaker on an active adapter did to its binding, oldest first. */
  get switchDecisions(): FakeSwitchDecision[] {
    return this.#decisions.map((decision) => ({ ...decision, at: new Date(decision.at) }));
  }

  /** Test control: whether the capacity check before an automatic switch passes, from now on (7.3). */
  setCapacityFits(fits: boolean | ((check: FakeFailoverCapacityCheck) => boolean)): void {
    this.#capacityFits = capacityCheck(fits);
  }

  /** Test control: opens the breaker now, as the rule does, automatic switch included (7.3). */
  trip(input: { dependency: Dependency; adapter: string; account: HealthAccount }): void {
    const breaker = this.#breaker(breakerKey(input.dependency, input.adapter, input.account));
    this.#open(breaker, input.dependency, input.adapter, input.account, this.#now().getTime());
  }

  #breaker(key: string): BreakerRecord {
    let breaker = this.#breakers.get(key);
    if (breaker === undefined) {
      breaker = { window: [], openedAt: null, probes: [], failedProbesInARow: 0 };
      this.#breakers.set(key, breaker);
    }
    return breaker;
  }

  /**
   * Whether work on the breaker may run now: `pass` while closed, `probe` for one of the
   * PROBES_AFTER_OPEN places once OPEN_MS has passed, `refuse` otherwise, with how long it stays open
   * at most: the rest of OPEN_MS, or, while the probes are in flight, until the first frees its place.
   */
  #admit(key: string): { gate: BreakerGate; at: number; retryAfterMs: number | undefined } {
    const now = this.#now().getTime();
    const breaker = this.#breakers.get(key);
    if (breaker === undefined || breaker.openedAt === null) return { gate: 'pass', at: now, retryAfterMs: undefined };
    const openFor = breaker.openedAt + BREAKER_RULE.OPEN_MS - now;
    if (openFor > 0) return { gate: 'refuse', at: now, retryAfterMs: openFor };
    breaker.probes = breaker.probes.filter((probeAt) => now - probeAt < BREAKER_RULE.OPEN_MS);
    if (breaker.probes.length >= BREAKER_RULE.PROBES_AFTER_OPEN) {
      return { gate: 'refuse', at: now, retryAfterMs: Math.min(...breaker.probes) + BREAKER_RULE.OPEN_MS - now };
    }
    breaker.probes.push(now);
    return { gate: 'probe', at: now, retryAfterMs: undefined };
  }

  #release(key: string, probeAt: number): void {
    const breaker = this.#breakers.get(key);
    if (breaker === undefined) return;
    const index = breaker.probes.indexOf(probeAt);
    if (index >= 0) breaker.probes.splice(index, 1);
  }

  #close(breaker: BreakerRecord): void {
    breaker.openedAt = null;
    breaker.window = [];
    breaker.probes = [];
    breaker.failedProbesInARow = 0;
  }

  #open(breaker: BreakerRecord, dependency: Dependency, adapter: string, account: HealthAccount, at: number): void {
    breaker.openedAt = at;
    breaker.window = [];
    breaker.probes = [];
    breaker.failedProbesInARow = 0;
    this.#openings.push({ dependency, adapter, account: { ...account }, at: new Date(at) });
    if (account.kind === 'default') this.#switchFrom(dependency, adapter, at);
  }

  /** The automatic switch (7.3): only the platform account's breaker on the active adapter moves new work. */
  #switchFrom(dependency: Dependency, from: string, at: number): void {
    const lookup = this.#lookup;
    if (lookup === undefined) return;
    let binding: Binding;
    try {
      binding = lookup.binding(dependency);
    } catch {
      return;
    }
    if (binding.active !== from) return;
    const decide = (outcome: FakeSwitchDecision['outcome'], to: string | null): void => {
      this.#decisions.push({ dependency, from, to, outcome, at: new Date(at) });
    };
    if (binding.mode !== 'auto') {
      decide('manual_mode', null);
      return;
    }
    const to = autoSwitchCandidates(binding, from).find(
      (id) =>
        binding.levels[id] === 'ready' &&
        this.breakerStatus({ dependency, adapter: id, account: { kind: 'default' } }) === 'closed',
    );
    if (to === undefined) {
      decide('no_ready_adapter', null);
      return;
    }
    if (!this.#capacityFits({ dependency, from, to })) {
      decide('no_capacity', null);
      return;
    }
    lookup.switchTo(dependency, to, { by: 'auto', reason: `the breaker on ${from} opened (7.3)` });
    decide('switched', to);
  }
}

function capacityCheck(
  fits: boolean | ((check: FakeFailoverCapacityCheck) => boolean),
): (check: FakeFailoverCapacityCheck) => boolean {
  return typeof fits === 'boolean' ? () => fits : fits;
}

const KEY_SEPARATOR = '\u0000';

function platformKey(dependency: Dependency, adapter: string): string {
  return ['default', dependency, adapter].join(KEY_SEPARATOR);
}

function orgKey(credentialId: CredentialId): string {
  return ['org', credentialId].join(KEY_SEPARATOR);
}

/** Breakers per account (7.3): per dependency and adapter on the default account, one per organization account. */
function breakerKey(dependency: Dependency, adapter: string, account: HealthAccount): string {
  return account.kind === 'default' ? platformKey(dependency, adapter) : orgKey(account.credentialId);
}

function checkedSample(sample: HealthSample): HealthSample {
  if (!DependencySchema.safeParse(sample.dependency).success) {
    throw new TypeError(`${String(sample.dependency)} is not a dependency (7.2)`);
  }
  if (!(sample.at instanceof Date) || Number.isNaN(sample.at.getTime())) throw new TypeError('a sample needs its time');
  if (!sample.ok && sample.failure === undefined) throw new TypeError('a failed sample names its failure (7.3)');
  return copySample(sample);
}

function copySample(sample: HealthSample): HealthSample {
  const base = {
    dependency: sample.dependency,
    adapter: sample.adapter,
    account: { ...sample.account },
    latencyMs: sample.latencyMs,
    probe: sample.probe,
    at: new Date(sample.at),
  };
  // An untyped caller's `{ ok: true, failure }` keeps only `ok` (checkedSample refuses the other shape).
  return sample.ok ? { ...base, ok: true } : { ...base, ok: false, failure: sample.failure };
}

// Failover (7.3, 10.6) --------------------------------------------------------------------------------

/** How a FakeFailover is built (7.3, 10.6). */
export interface FakeFailoverOptions {
  /** Where new work's adapter comes from: the binding's active adapter (7.2). */
  lookup: AdapterLookup;
  /**
   * The breakers that gate new work and get its samples. Default: a new FakeHealthRecorder on the same
   * clock, which switches bindings when `lookup` is a FakeAdapterLookup.
   */
  recorder?: FakeHealthRecorder;
  /**
   * Resolves an organization's credential for work with `orgId` on an adapter whose vendor holds
   * organization credentials (7.5). Such work throws without it.
   */
  credentials?: CredentialResolver;
  /** The clock of latencies and sample times; use the recorder's. Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

/**
 * `withFailover` (10.6, W1-FAIL) over a lookup, a FakeHealthRecorder and a credential resolver. It
 * runs `fn` once on the active adapter, for new work, and records one sample:
 * - With `orgId`, on an adapter whose `vendor` holds organization credentials (engines, carriers, and
 *   the OpenAI text model and embedder: 7.5, Q17), it resolves `credentialFor(orgId, vendor)`, runs
 *   `fn` on the adapter bound to exactly that credential (`{ credential }`), and records the outcome on
 *   the credential's account (`healthAccountOf`). An adapter whose `vendor` is null or absent runs on
 *   the default account, bound to `{ orgId }`, which it ignores (Q4, Q17).
 * - On the default account, the platform breaker gates the run. While it is open the work can't move
 *   here (the automatic switch moves the binding, which new lookups read within 5 seconds, 7.2), so
 *   the run is refused with a VendorError `unavailable` naming the adapter, `retryAfterMs` set to how
 *   long the breaker stays open at most; `fn` isn't called and nothing is recorded. Once OPEN_MS has
 *   passed, PROBES_AFTER_OPEN runs go through as the probe (7.3). An organization account is gated by
 *   `credentialFor`, which gives the default while its breaker is open, or for a phone carrier throws
 *   OwnCarrierUnavailableError: that passes through, `fn` isn't called and nothing is recorded (review
 *   item 64; Q202).
 * - A thrown VendorError is recorded as a failure of its kind, and `failureOf` reads a failure out of
 *   a result. Results and errors pass through unchanged; an error that isn't a VendorError records
 *   nothing, because it says nothing about the vendor. Nothing is retried on another adapter.
 *
 * Test controls: `recorder` and `samples`.
 */
export class FakeFailover implements Failover, BreakerState {
  /** Test control: the recorder whose breakers gate new work. */
  readonly recorder: FakeHealthRecorder;
  readonly #lookup: AdapterLookup;
  readonly #credentials: CredentialResolver | undefined;
  readonly #now: () => Date;

  constructor(options: FakeFailoverOptions) {
    this.#lookup = options.lookup;
    this.#credentials = options.credentials;
    this.#now = options.now ?? stoppedClock;
    this.recorder =
      options.recorder ??
      new FakeHealthRecorder({
        lookup: options.lookup instanceof FakeAdapterLookup ? options.lookup : undefined,
        now: this.#now,
      });
  }

  async withFailover<K extends Dependency, T>(
    dependency: K,
    fn: (adapter: AdapterOf<K>) => Promise<T>,
    options: FailoverOptions<T> = {},
  ): Promise<T> {
    const { orgId } = options;
    const picked =
      orgId === undefined ? this.#lookup.adapterFor(dependency) : this.#lookup.adapterFor(dependency, { orgId });
    const id = picked.id;
    const vendor = vendorOf(picked);
    let adapter = picked;
    let account: HealthAccount = { kind: 'default' };
    if (orgId !== undefined && vendor !== null) {
      const resolver = this.#credentials;
      if (resolver === undefined) throw new Error('FakeFailover needs the credentials option for work with orgId');
      const credential = await resolver.credentialFor(orgId, vendor);
      account = healthAccountOf(credential);
      const bound = this.#lookup.adapter(dependency, id, { credential });
      if (bound === null) throw new Error(`the lookup has no ${dependency} adapter ${id}`);
      adapter = bound;
    }

    let probeAt: number | null = null;
    if (account.kind === 'default') {
      const gate = platformGate(this.recorder).admit(dependency, id);
      if (gate.gate === 'refuse') {
        throw new VendorError({
          kind: 'unavailable',
          adapter: id,
          message: `the breaker on ${id} is open (7.3)`,
          retryAfterMs: gate.retryAfterMs,
        });
      }
      if (gate.gate === 'probe') probeAt = gate.at;
    }
    const release = (): void => {
      if (probeAt !== null) platformGate(this.recorder).release(dependency, id, probeAt);
    };

    const started = this.#now().getTime();
    let result: T;
    let failure: VendorFailureKind | null;
    try {
      result = await fn(adapter);
      failure = options.failureOf === undefined ? null : options.failureOf(result);
    } catch (error) {
      if (isVendorError(error)) await this.#record(dependency, id, account, error.kind, started);
      else release();
      throw error;
    }
    await this.#record(dependency, id, account, failure, started);
    return result;
  }

  /** The recorder's answer (BreakerState, 7.3). */
  orgAccountOpen(credentialId: CredentialId): Promise<boolean> {
    return this.recorder.orgAccountOpen(credentialId);
  }

  orgAccountClosed(credentialId: CredentialId): Promise<boolean> {
    return this.recorder.orgAccountClosed(credentialId);
  }

  /** Test control: every sample the recorder holds, oldest first. */
  get samples(): HealthSample[] {
    return this.recorder.samples;
  }

  async #record(
    dependency: Dependency,
    adapter: string,
    account: HealthAccount,
    failure: VendorFailureKind | null,
    started: number,
  ): Promise<void> {
    const ended = this.#now().getTime();
    const base = {
      dependency,
      adapter,
      account,
      latencyMs: Math.max(0, ended - started),
      probe: false,
      at: new Date(ended),
    };
    const sample: HealthSample = failure === null ? { ...base, ok: true } : { ...base, ok: false, failure };
    await this.recorder.record(sample);
  }
}

function platformGate(recorder: FakeHealthRecorder): PlatformGate {
  const gate = platformGates.get(recorder);
  if (gate === undefined) throw new Error('not a FakeHealthRecorder');
  return gate;
}

/**
 * The vendor whose organization credentials the adapter uses (engines, carriers, and text models and
 * embedders whose `vendor` isn't null: 7.5, Q17), or null.
 */
function vendorOf(adapter: Adapter): Vendor | null {
  if (!('vendor' in adapter)) return null;
  const parsed = VendorSchema.safeParse(adapter.vendor);
  return parsed.success ? parsed.data : null;
}
