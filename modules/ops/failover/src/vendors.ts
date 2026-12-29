// What /v1/ops/vendors does (10.4 "Vendors"; design 7.2 to 7.4): list the bindings with each adapter's
// level, health and breaker; move new work to another adapter by hand (`failover`) or back to the
// primary (`switch-back`); and make a fallback Ready (`prepare`). The routes in routes.ts call these.

import {
  type AdapterLookup,
  type Binding,
  type Credential,
  type CredentialResolver,
  type Dependency,
  DomainError,
  type EventSink,
  extraPermissionAllowed,
  type KitCaller,
  SYNTHETIC_PROBES,
  VENDOR_SWITCH_EXTRA_PERMISSIONS,
  VENDOR_SWITCHING,
  type Vendor,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type PlatformTransaction, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { SwitchMade } from './alerts.ts';
import { readBinding, readBindings, setLevel, switchBinding } from './bindings.ts';
import { type BreakerStatus, breakerStatuses, breakerStatusesIn, platformBreakerKey } from './breakers.ts';
import { vendorOf } from './failover.ts';
import { scoped } from './tables.ts';

/** One adapter of a binding as `GET /v1/ops/vendors` shows it (VendorBindingSchema). */
export interface VendorAdapterView {
  id: string;
  level: 'coded' | 'ready' | 'live';
  /** The platform breaker is closed and the adapter's latest sample on the default account passed. */
  healthy: boolean;
  breaker: BreakerStatus;
  /** When the adapter's latest sample on the default account was taken; null when it has none. */
  checked_at: string | null;
}

/** A binding as `/v1/ops/vendors` answers it: snake_case and ISO 8601 (10.4). */
export interface VendorBindingView {
  dependency: Dependency;
  active_adapter: string;
  mode: 'auto' | 'manual';
  adapters: VendorAdapterView[];
}

export interface VendorOpsOptions {
  /** The Voice database: bindings, samples and breakers, read and written as the platform. */
  db: Kysely<VoiceDatabase>;
  /** F5's lookup: the adapter `prepare` runs on (10.6). */
  lookup: AdapterLookup;
  /**
   * W1-CRED's resolver: the operator's default credential `prepare` creates the fallback's objects with
   * (7.5). Read only when `prepare` needs it, so listing works before W1-CRED is wired.
   */
  credentials: () => Pick<CredentialResolver, 'byId'>;
  /** W1-EVT's sink for `vendor.failover` and `vendor.switched_back` (10.5). Read only when switching. */
  events: () => EventSink<PlatformTransaction>;
  /**
   * Runs a committed switch's effect (VendorFailover.afterSwitch, with the effects wired in
   * createFailoverServices), or null when W1-FAIL isn't wired in this process.
   */
  afterSwitch: () => ((made: SwitchMade) => Promise<void>) | null;
  logger?: Logger;
  now?: () => Date;
}

/** A request to move a dependency (VendorSwitchSchema). */
export interface VendorSwitchInput {
  to?: string | undefined;
  reason: string;
}

/** The operator's vendor actions (10.4 "Vendors"). */
export class VendorOps {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #lookup: AdapterLookup;
  readonly #credentials: () => Pick<CredentialResolver, 'byId'>;
  readonly #events: () => EventSink<PlatformTransaction>;
  readonly #afterSwitch: () => ((made: SwitchMade) => Promise<void>) | null;
  readonly #logger: Logger | undefined;
  readonly #now: () => Date;

  constructor(options: VendorOpsOptions) {
    this.#db = options.db;
    this.#lookup = options.lookup;
    this.#credentials = options.credentials;
    this.#events = options.events;
    this.#afterSwitch = options.afterSwitch;
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date());
  }

  /** Every binding row, by dependency. A dependency with no row yet isn't listed (QUESTIONS.md Q6). */
  async list(): Promise<VendorBindingView[]> {
    const bindings = await withPlatform(this.#db, (tx) => readBindings(tx));
    const views: VendorBindingView[] = [];
    for (const binding of bindings) views.push(await this.#view(binding));
    return views;
  }

  /**
   * `POST /v1/ops/vendors/{dependency}/failover` (7.3): moves new work to `to`, or to the first Ready
   * adapter after the active one. The target must be Ready (7.4: Coded adapters take no traffic; run
   * `prepare` first) and must not be the primary, which `switch-back` handles. Works in either mode and
   * on dependencies only an operator switches (7.1). Failing over `carrier` moves `carrier.numbers` to
   * the same carrier in the same transaction (contracts Q1, `MANUAL_ONLY_DEPENDENCIES`). Emits
   * `vendor.failover` for each binding moved, then runs each switch's effect once committed.
   */
  async failover(caller: KitCaller, actAs: boolean, dependency: Dependency, input: VendorSwitchInput) {
    checkExtraPermission(caller, actAs, dependency);
    const at = this.#now();
    const { binding, made } = await withPlatform(this.#db, async (tx) => {
      const current = await this.#locked(tx, dependency);
      const to =
        input.to ??
        current.order.slice(current.order.indexOf(current.active) + 1).find((id) => current.levels[id] === 'ready');
      if (to === undefined) {
        throw new DomainError(
          'conflict',
          `no Ready adapter follows ${current.active} in the ${dependency} binding; prepare one first`,
        );
      }
      checkTarget(current, to);
      if (to === current.order[0]) {
        throw new DomainError(
          'conflict',
          `${to} is the primary adapter of ${dependency}: use switch-back to move back to it (7.3)`,
        );
      }
      const audit = { by: caller.userId, reason: input.reason, at, event: 'vendor.failover' as const };
      // New numbers follow the carrier an operator fails over to (7.1; contracts Q1).
      const numbers = dependency === 'carrier' ? await readBinding(tx, 'carrier.numbers', { lock: true }) : null;
      const moveNumbers = numbers !== null && numbers.active !== to;
      if (moveNumbers) checkTarget(numbers, to);
      const moved = await switchBinding(tx, this.#events(), current, to, audit);
      const switches: SwitchMade[] = [made_(dependency, current.active, to, caller.userId, 'failover', at)];
      if (moveNumbers) {
        await switchBinding(tx, this.#events(), numbers, to, audit);
        switches.push(made_('carrier.numbers', numbers.active, to, caller.userId, 'failover', at));
      }
      return { binding: moved, made: switches };
    });
    this.#logger?.warn('vendor failed over by an operator', { dependency, to: binding.active, by: caller.userId });
    await this.#afterSwitches(made);
    return this.#view(binding);
  }

  /**
   * `POST /v1/ops/vendors/{dependency}/switch-back` (7.3): moves new work back to the first adapter of
   * the order, offered "once the primary's probes have passed for 15 minutes", which this checks
   * (QUESTIONS.md Q7). Switching `carrier` back also moves `carrier.numbers` back when it is on the same
   * carrier. Emits `vendor.switched_back` for each binding moved, then runs each switch's effect.
   */
  async switchBack(caller: KitCaller, actAs: boolean, dependency: Dependency, input: VendorSwitchInput) {
    checkExtraPermission(caller, actAs, dependency);
    const at = this.#now();
    const { binding, made } = await withPlatform(this.#db, async (tx) => {
      const current = await this.#locked(tx, dependency);
      const primary = current.order[0] ?? current.active;
      if (input.to !== undefined && input.to !== primary) {
        throw new DomainError('invalid_input', `switch-back moves only to the primary adapter, ${primary}`);
      }
      if (current.active === primary) throw new DomainError('conflict', `${primary} is already the active adapter`);
      checkTarget(current, primary);
      const key = platformBreakerKey(dependency, primary);
      // Read through this transaction: a second connection while the row is locked could exhaust the pool.
      const status = (await breakerStatusesIn(tx, this.#now, [key])).get(key) ?? 'closed';
      if (status !== 'closed') {
        throw new DomainError('conflict', `the breaker on ${primary} is ${status.replace('_', '-')}`);
      }
      const since = await probesPassingSince(tx, dependency, primary, at);
      const needed = VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS;
      if (since === null || at.getTime() - since.getTime() < needed) {
        throw new DomainError(
          'conflict',
          `${primary}'s probes have not passed for ${needed / 60_000} minutes yet (7.3)`,
        );
      }
      const audit = { by: caller.userId, reason: input.reason, at, event: 'vendor.switched_back' as const };
      const numbers = dependency === 'carrier' ? await readBinding(tx, 'carrier.numbers', { lock: true }) : null;
      const moveNumbers = numbers !== null && numbers.active === current.active && numbers.order.includes(primary);
      if (moveNumbers) checkTarget(numbers, primary);
      const moved = await switchBinding(tx, this.#events(), current, primary, audit);
      const switches: SwitchMade[] = [made_(dependency, current.active, primary, caller.userId, 'switch_back', at)];
      if (moveNumbers) {
        await switchBinding(tx, this.#events(), numbers, primary, audit);
        switches.push(made_('carrier.numbers', numbers.active, primary, caller.userId, 'switch_back', at));
      }
      return { binding: moved, made: switches };
    });
    this.#logger?.warn('vendor switched back by an operator', { dependency, to: binding.active, by: caller.userId });
    await this.#afterSwitches(made);
    return this.#view(binding);
  }

  /**
   * `POST /v1/ops/vendors/{dependency}/prepare` (7.3, 7.4, 10.6): runs the adapter's optional
   * `prepare(credential)` with the operator's default credential at its vendor, which creates its
   * accounts, agents, voices, webhooks and trunks, then its `check()` (with that credential, for an
   * adapter whose vendor holds credentials), and marks a Coded adapter Ready only when the check passes.
   * An adapter with neither can't be verified and is refused. The adapter is `to`, or the first Coded
   * one after the active one. `search.index` is refused: its fallback needs a backfill and a
   * verification, which belong to the search index (7.6; QUESTIONS.md Q8).
   */
  async prepare(dependency: Dependency, input: VendorSwitchInput): Promise<VendorBindingView> {
    if (dependency === 'search.index') {
      throw new DomainError(
        'conflict',
        'search.index is prepared by its backfill and verification (7.3, 7.6), not here',
      );
    }
    const current = await withPlatform(this.#db, (tx) => this.#locked(tx, dependency));
    const target =
      input.to ??
      current.order.slice(current.order.indexOf(current.active) + 1).find((id) => current.levels[id] === 'coded');
    if (target === undefined) {
      throw new DomainError('conflict', `no Coded adapter follows ${current.active} in ${dependency}`);
    }
    if (!current.order.includes(target)) {
      throw new DomainError('not_found', `${target} is not in the ${dependency} binding`);
    }
    if (target === current.active) throw new DomainError('conflict', `${target} is the active adapter`);
    const probe = this.#lookup.adapter(dependency, target);
    if (probe === null) throw new DomainError('conflict', `${target} is not coded in this build`);
    const vendor = vendorOf(probe);
    const credential = vendor === null ? null : await this.#defaultCredential(vendor);
    if (vendor !== null && credential === null) {
      throw new DomainError('unavailable', `the operator's default credential for ${target} is not configured`);
    }
    // The operator's default account: bound to exactly its credential when the vendor holds credentials.
    const adapter: object =
      credential === null ? probe : (this.#lookup.adapter(dependency, target, { credential }) ?? probe);
    const prepareFn = methodOf(adapter, 'prepare');
    const checkFn = methodOf(adapter, 'check');
    if (prepareFn === null && checkFn === null) {
      throw new DomainError('conflict', `${target} has no way to be checked here; mark it Ready by hand once verified`);
    }
    // Vendor calls run outside any transaction: a slow vendor never holds the binding's row.
    if (prepareFn !== null) {
      if (credential === null) throw new DomainError('unavailable', `${target} needs a credential to be prepared`);
      await prepareFn(credential);
    }
    if (checkFn !== null) {
      try {
        await checkFn(credential ?? undefined);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new DomainError(
          'conflict',
          `${target} failed its check, so it stays ${current.levels[target] ?? 'coded'}: ${detail}`,
        );
      }
    }
    const binding = await withPlatform(this.#db, async (tx) => {
      const locked = await this.#locked(tx, dependency);
      if (locked.levels[target] !== 'coded') return locked;
      return setLevel(tx, locked, target, 'ready');
    });
    this.#logger?.info('vendor adapter prepared', { dependency, adapter: target, reason: input.reason });
    return this.#view(binding);
  }

  async #afterSwitches(made: readonly SwitchMade[]): Promise<void> {
    const after = this.#afterSwitch();
    if (after === null) {
      this.#logger?.error('vendor switched, but no switch effects are wired; finish them by hand (7.3)', {
        switches: made.map((m) => `${m.dependency}:${m.from}->${m.to}`).join(','),
      });
      return;
    }
    for (const m of made) await after(m);
  }

  async #defaultCredential(vendor: Vendor): Promise<Credential | null> {
    return this.#credentials().byId(`env:${vendor}`);
  }

  async #locked(tx: PlatformTransaction, dependency: Dependency): Promise<Binding> {
    const binding = await readBinding(tx, dependency, { lock: true });
    if (binding === null) throw new DomainError('not_found', `${dependency} has no binding yet`);
    return binding;
  }

  async #view(binding: Binding): Promise<VendorBindingView> {
    const keys = binding.order.map((id) => platformBreakerKey(binding.dependency, id));
    const byKey = await breakerStatuses(this.#db, this.#now, keys);
    const statuses = new Map(binding.order.map((id, i) => [id, byKey.get(keys[i] ?? '') ?? 'closed']));
    const latest = await withPlatform(this.#db, (tx) =>
      latestSamples(tx, binding.dependency, binding.order, this.#now()),
    );
    return {
      dependency: binding.dependency,
      active_adapter: binding.active,
      mode: binding.mode,
      adapters: binding.order.map((id) => {
        const breaker = statuses.get(id) ?? 'closed';
        const sample = latest.get(id);
        return {
          id,
          level: binding.levels[id] ?? 'coded',
          healthy: breaker === 'closed' && sample !== undefined && sample.ok,
          breaker,
          checked_at: sample === undefined ? null : sample.at.toISOString(),
        };
      }),
    };
  }
}

function made_(
  dependency: Dependency,
  from: string,
  to: string,
  by: string,
  kind: SwitchMade['kind'],
  at: Date,
): SwitchMade {
  return { dependency, from, to, by, kind, at };
}

/** An adapter's optional method, bound to it, or null. */
function methodOf(adapter: object, name: 'prepare' | 'check'): ((credential?: Credential) => Promise<void>) | null {
  const method: unknown = (adapter as Record<string, unknown>)[name];
  return typeof method === 'function' ? (credential) => method.call(adapter, credential) : null;
}

function checkExtraPermission(caller: KitCaller, actAs: boolean, dependency: Dependency): void {
  const extra = VENDOR_SWITCH_EXTRA_PERMISSIONS[dependency];
  if (extra !== undefined && !extraPermissionAllowed(caller.permissions, extra, { actAs })) {
    throw new DomainError('not_allowed', `switching ${dependency} also needs ${extra}`);
  }
}

function checkTarget(binding: Binding, to: string): void {
  if (!binding.order.includes(to))
    throw new DomainError('not_found', `${to} is not in the ${binding.dependency} binding`);
  if (binding.active === to) throw new DomainError('conflict', `${to} is already the active adapter`);
  if (binding.levels[to] !== 'ready') {
    throw new DomainError('conflict', `${to} is ${binding.levels[to] ?? 'coded'}, not Ready: prepare it first (7.4)`);
  }
}

/**
 * How far back the list looks for an adapter's latest sample: two rounds of the slowest probe rhythm
 * (13.4: hourly on each Ready fallback). An adapter with nothing newer shows no check and isn't healthy.
 */
const LATEST_SAMPLE_WINDOW_MS = 2 * SYNTHETIC_PROBES.READY_FALLBACK_INTERVAL_MS;

/** How far back switch-back reads the primary's probes: twice the period they must have passed for. */
const PROBE_HISTORY_MS = 2 * VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS;

/** Each adapter's latest sample on the default account, within LATEST_SAMPLE_WINDOW_MS. */
async function latestSamples(
  tx: PlatformTransaction,
  dependency: Dependency,
  adapters: readonly string[],
  now: Date,
): Promise<Map<string, { ok: boolean; at: Date }>> {
  const out = new Map<string, { ok: boolean; at: Date }>();
  if (adapters.length === 0) return out;
  const rows = await scoped(tx, (db) =>
    db
      .selectFrom('ops.vendor_health')
      .select(['adapter', 'ok', 'at'])
      .distinctOn('adapter')
      .where('at', '>', new Date(now.getTime() - LATEST_SAMPLE_WINDOW_MS))
      .where('dependency', '=', dependency)
      .where('account_kind', '=', 'default')
      .where('adapter', 'in', [...adapters])
      .orderBy('adapter')
      .orderBy('at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  );
  for (const row of rows) out.set(row.adapter, { ok: row.ok, at: row.at });
  return out;
}

/**
 * Since when the adapter's probes on the default account have passed without a break (7.3 "once the
 * primary's probes have passed for 15 minutes"), or null: when it has no passing probe since its last
 * failed one, or its latest probe is older than the switch-back period, so the probes stopped.
 */
export async function probesPassingSince(
  tx: PlatformTransaction,
  dependency: Dependency,
  adapter: string,
  now: Date,
): Promise<Date | null> {
  // Only the recent probes matter, and the index on (dependency, adapter, account, at) finds them.
  const since = new Date(now.getTime() - PROBE_HISTORY_MS);
  const row = await scoped(tx, (db) =>
    db
      .selectFrom('ops.vendor_health')
      .select([
        sql<Date | null>`max(at) filter (where not ok)`.as('last_failed'),
        sql<Date | null>`max(at)`.as('latest'),
      ])
      .where('at', '>', since)
      .where('dependency', '=', dependency)
      .where('adapter', '=', adapter)
      .where('account_kind', '=', 'default')
      .where('probe', '=', true)
      .executeTakeFirst(),
  );
  const latest = row?.latest ?? null;
  if (
    latest === null ||
    now.getTime() - new Date(latest).getTime() > VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS
  ) {
    return null;
  }
  const lastFailed = row?.last_failed ?? null;
  const first = await scoped(tx, (db) => {
    let query = db
      .selectFrom('ops.vendor_health')
      .select(sql<Date | null>`min(at)`.as('first_passed'))
      .where('at', '>', since)
      .where('dependency', '=', dependency)
      .where('adapter', '=', adapter)
      .where('account_kind', '=', 'default')
      .where('probe', '=', true)
      .where('ok', '=', true);
    if (lastFailed !== null) query = query.where('at', '>', new Date(lastFailed));
    return query.executeTakeFirst();
  });
  return first?.first_passed == null ? null : new Date(first.first_passed);
}
