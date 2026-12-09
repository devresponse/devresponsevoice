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
  VENDOR_SWITCH_EXTRA_PERMISSIONS,
  VENDOR_SWITCHING,
  type Vendor,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type PlatformTransaction, platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { readBinding, readBindings, setLevel, switchBinding } from './bindings.ts';
import { type BreakerStatus, breakerStatuses, platformBreakerKey } from './breakers.ts';
import { vendorOf } from './failover.ts';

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
  readonly #logger: Logger | undefined;
  readonly #now: () => Date;

  constructor(options: VendorOpsOptions) {
    this.#db = options.db;
    this.#lookup = options.lookup;
    this.#credentials = options.credentials;
    this.#events = options.events;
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
   * on dependencies only an operator switches (7.1). Emits `vendor.failover`.
   */
  async failover(caller: KitCaller, actAs: boolean, dependency: Dependency, input: VendorSwitchInput) {
    checkExtraPermission(caller, actAs, dependency);
    const binding = await withPlatform(this.#db, async (tx) => {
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
      return switchBinding(tx, this.#events(), current, to, {
        by: caller.userId,
        reason: input.reason,
        at: this.#now(),
        event: 'vendor.failover',
      });
    });
    this.#logger?.warn('vendor failed over by an operator', { dependency, to: binding.active, by: caller.userId });
    return this.#view(binding);
  }

  /**
   * `POST /v1/ops/vendors/{dependency}/switch-back` (7.3): moves new work back to the first adapter of
   * the order, offered "once the primary's probes have passed for 15 minutes", which this checks
   * (QUESTIONS.md Q7). Emits `vendor.switched_back`.
   */
  async switchBack(caller: KitCaller, actAs: boolean, dependency: Dependency, input: VendorSwitchInput) {
    checkExtraPermission(caller, actAs, dependency);
    const binding = await withPlatform(this.#db, async (tx) => {
      const current = await this.#locked(tx, dependency);
      const primary = current.order[0] ?? current.active;
      if (input.to !== undefined && input.to !== primary) {
        throw new DomainError('invalid_input', `switch-back moves only to the primary adapter, ${primary}`);
      }
      if (current.active === primary) throw new DomainError('conflict', `${primary} is already the active adapter`);
      checkTarget(current, primary);
      const key = platformBreakerKey(dependency, primary);
      const status = (await breakerStatuses(this.#db, this.#now, [key])).get(key) ?? 'closed';
      if (status !== 'closed')
        throw new DomainError('conflict', `the breaker on ${primary} is ${status.replace('_', '-')}`);
      const since = await probesPassingSince(tx, dependency, primary, this.#now());
      const needed = VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS;
      if (since === null || this.#now().getTime() - since.getTime() < needed) {
        throw new DomainError(
          'conflict',
          `${primary}'s probes have not passed for ${needed / 60_000} minutes yet (7.3)`,
        );
      }
      return switchBinding(tx, this.#events(), current, primary, {
        by: caller.userId,
        reason: input.reason,
        at: this.#now(),
        event: 'vendor.switched_back',
      });
    });
    this.#logger?.warn('vendor switched back by an operator', { dependency, to: binding.active, by: caller.userId });
    return this.#view(binding);
  }

  /**
   * `POST /v1/ops/vendors/{dependency}/prepare` (7.3, 7.4, 10.6): runs the adapter's optional
   * `prepare(credential)` with the operator's default credential at its vendor, which creates its
   * accounts, agents, voices, webhooks and trunks, then marks a Coded adapter Ready. The adapter is
   * `to`, or the first Coded one after the active one. `search.index` is refused: its fallback needs a
   * backfill and a verification, which belong to the search index (7.6; QUESTIONS.md Q8).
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
    if (target === undefined)
      throw new DomainError('conflict', `no Coded adapter follows ${current.active} in ${dependency}`);
    if (!current.order.includes(target))
      throw new DomainError('not_found', `${target} is not in the ${dependency} binding`);
    if (target === current.active) throw new DomainError('conflict', `${target} is the active adapter`);
    const adapter = this.#lookup.adapter(dependency, target);
    if (adapter === null) throw new DomainError('conflict', `${target} is not coded in this build`);
    if ('prepare' in adapter && typeof adapter.prepare === 'function') {
      const vendor = vendorOf(adapter);
      const credential = vendor === null ? null : await this.#defaultCredential(vendor);
      if (credential === null) {
        throw new DomainError('unavailable', `the operator's default credential for ${target} is not configured`);
      }
      // A vendor call outside any transaction: a slow vendor never holds the binding's row.
      await adapter.prepare(credential);
    }
    const binding = await withPlatform(this.#db, async (tx) => {
      const locked = await this.#locked(tx, dependency);
      if (locked.levels[target] !== 'coded') return locked;
      return setLevel(tx, locked, target, 'ready');
    });
    this.#logger?.info('vendor adapter prepared', { dependency, adapter: target, reason: input.reason });
    return this.#view(binding);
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
    const latest = await withPlatform(this.#db, (tx) => latestSamples(tx, binding.dependency, binding.order));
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

/** Each adapter's latest sample on the default account. */
async function latestSamples(
  tx: PlatformTransaction,
  dependency: Dependency,
  adapters: readonly string[],
): Promise<Map<string, { ok: boolean; at: Date }>> {
  const out = new Map<string, { ok: boolean; at: Date }>();
  if (adapters.length === 0) return out;
  const rows = await platformDb(tx)
    .selectFrom('vendor_health')
    .select(['adapter', 'ok', 'at'])
    .distinctOn('adapter')
    .where('dependency', '=', dependency)
    .where('account_kind', '=', 'default')
    .where('adapter', 'in', [...adapters])
    .orderBy('adapter')
    .orderBy('at', 'desc')
    .orderBy('id', 'desc')
    .execute();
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
  const row = await platformDb(tx)
    .selectFrom('vendor_health')
    .select([sql<Date | null>`max(at) filter (where not ok)`.as('last_failed'), sql<Date | null>`max(at)`.as('latest')])
    .where('dependency', '=', dependency)
    .where('adapter', '=', adapter)
    .where('account_kind', '=', 'default')
    .where('probe', '=', true)
    .executeTakeFirst();
  const latest = row?.latest ?? null;
  if (
    latest === null ||
    now.getTime() - new Date(latest).getTime() > VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS
  ) {
    return null;
  }
  const lastFailed = row?.last_failed ?? null;
  let query = platformDb(tx)
    .selectFrom('vendor_health')
    .select(sql<Date | null>`min(at)`.as('first_passed'))
    .where('dependency', '=', dependency)
    .where('adapter', '=', adapter)
    .where('account_kind', '=', 'default')
    .where('probe', '=', true)
    .where('ok', '=', true);
  if (lastFailed !== null) query = query.where('at', '>', new Date(lastFailed));
  const first = await query.executeTakeFirst();
  return first?.first_passed == null ? null : new Date(first.first_passed);
}
