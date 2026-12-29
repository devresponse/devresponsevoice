// `withFailover`, `HealthRecorder` and `BreakerState` (design 7.3, 7.5, 10.6; contracts Failover,
// HealthRecorder, BreakerState, QUESTIONS.md Q4, Q6, Q69 to Q71, Q195, Q197, Q202), over F5's adapter
// lookup, the breakers in the Voice database and W1-CRED's `credentialFor`.

import {
  type Adapter,
  type AdapterLookup,
  type AdapterOf,
  autoSwitchCandidates,
  type BreakerState as BreakerStateContract,
  type CredentialId,
  type CredentialResolver,
  type Dependency,
  type EventSink,
  type Failover,
  type FailoverOptions,
  type HealthAccount,
  type HealthRecorder,
  type HealthSample,
  healthAccountOf,
  isVendorError,
  MANUAL_ONLY_DEPENDENCIES,
  type Vendor,
  VendorError,
  type VendorFailureKind,
  VendorSchema,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { PlatformTransaction, VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import {
  type FailoverAlerts,
  runSwitchEffect,
  type SwitchDecision,
  type SwitchEffects,
  type SwitchMade,
  sendAlerts,
} from './alerts.ts';
import { readBinding, switchBinding } from './bindings.ts';
import {
  type BreakerOpening,
  type BreakerStatus,
  Breakers,
  orgBreakerKey,
  platformBreakerKey,
  type Recorded,
} from './breakers.ts';
import type { CapacityCheck } from './capacity.ts';

export interface VendorFailoverOptions {
  /** The Voice database: `ops.vendor_bindings`, `ops.vendor_health` and `ops.failover_breakers`, as the ops module. */
  db: Kysely<VoiceDatabase>;
  /** F5's lookup (`createAdapterLookup` in packages/jobs): the binding's active adapter for new work (7.2). */
  lookup: AdapterLookup;
  /**
   * W1-CRED's resolver, for new work of an organization on an adapter whose vendor holds organization
   * credentials (7.5). It reads this object's BreakerState, so pass a function when the two are built
   * together.
   */
  credentials: Pick<CredentialResolver, 'credentialFor'> | (() => Pick<CredentialResolver, 'credentialFor'>);
  /** W1-EVT's sink for the operator's `vendor.failover` event (10.5). */
  events: EventSink<PlatformTransaction>;
  /** The capacity check before an automatic switch (7.3; `headroomCapacityCheck`). */
  capacity: CapacityCheck;
  /**
   * Where a refused organization credential or its exhausted quota is reported (7.5 "On failure";
   * W1-CRED's `reportFailure`), when the work ran on it. Absent: not reported here (QUESTIONS.md Q4).
   */
  credentialFailures?: Pick<CredentialResolver, 'reportFailure'>;
  /** Breaker openings, switch decisions and failed effects, after they commit (13.4; QUESTIONS.md Q3). */
  alerts?: FailoverAlerts;
  /**
   * What switching does beyond the binding, per dependency (7.3), called after every switch commits:
   * automatic, an operator's failover and a switch-back (QUESTIONS.md Q14).
   */
  effects?: SwitchEffects;
  logger?: Logger;
  /** The clock of breaker periods, latencies and sample times. Default `() => new Date()`. */
  now?: () => Date;
}

/**
 * W1-FAIL in one object: `withFailover` for new work, `record` for work pinned to an adapter and for
 * W1-OPS's probes, and `orgAccountOpen` for W1-CRED. Build one per process; the breakers themselves
 * live in the database, so every process shares them.
 */
export class VendorFailover implements Failover, HealthRecorder, BreakerStateContract {
  readonly #lookup: AdapterLookup;
  readonly #credentials: () => Pick<CredentialResolver, 'credentialFor'>;
  readonly #events: EventSink<PlatformTransaction>;
  readonly #capacity: CapacityCheck;
  readonly #credentialFailures: Pick<CredentialResolver, 'reportFailure'> | undefined;
  readonly #alerts: FailoverAlerts | undefined;
  readonly #effects: SwitchEffects | undefined;
  readonly #logger: Logger | undefined;
  readonly #now: () => Date;
  readonly #breakers: Breakers;

  constructor(options: VendorFailoverOptions) {
    this.#lookup = options.lookup;
    const credentials = options.credentials;
    this.#credentials = typeof credentials === 'function' ? credentials : () => credentials;
    this.#events = options.events;
    this.#capacity = options.capacity;
    this.#credentialFailures = options.credentialFailures;
    this.#alerts = options.alerts;
    this.#effects = options.effects;
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date());
    this.#breakers = new Breakers({
      db: options.db,
      now: this.#now,
      onPlatformOpen: (tx, opening) => this.#switchFrom(tx, opening),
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
    // The version the work ran on, so a refusal of a key replaced since isn't pinned on the new one (contracts Q248).
    let version: number | undefined;
    if (orgId !== undefined && vendor !== null) {
      // OwnCarrierUnavailableError passes through: fn isn't called and nothing is recorded (Q202).
      const credential = await this.#credentials().credentialFor(orgId, vendor);
      account = healthAccountOf(credential);
      version = credential.version;
      const bound = this.#lookup.adapter(dependency, id, { credential });
      if (bound === null) throw new Error(`the lookup has no ${dependency} adapter ${id}`);
      adapter = bound;
    }

    // The platform breaker gates work on the default account. An organization account is gated by
    // credentialFor, which gives the default while its breaker is open (7.5).
    let probe: { key: string; at: Date } | null = null;
    if (account.kind === 'default') {
      const key = platformBreakerKey(dependency, id);
      const gate = await this.#admit(key);
      if (gate.gate === 'refuse') {
        throw new VendorError({
          kind: 'unavailable',
          adapter: id,
          message: `the breaker on ${id} is open (7.3)`,
          retryAfterMs: gate.retryAfterMs,
        });
      }
      if (gate.gate === 'probe') probe = { key, at: gate.probeAt };
    }

    const started = this.#now().getTime();
    let result: T;
    try {
      result = await fn(adapter);
    } catch (error) {
      if (isVendorError(error)) {
        await this.#recordWork(dependency, id, account, error.kind, started, error.message, version);
      } else if (probe !== null) {
        // An error of the work itself says nothing about the vendor: free the probe's place (Q70).
        await this.#breakers.release(probe.key, probe.at).catch((releaseError: unknown) => {
          this.#logger?.error('failover: freeing a probe place failed', { error: messageOf(releaseError) });
        });
      }
      throw error;
    }
    let failure: VendorFailureKind | null = null;
    if (options.failureOf !== undefined) failure = options.failureOf(result);
    await this.#recordWork(dependency, id, account, failure, started, null, version);
    return result;
  }

  /** Records one outcome and applies the breaker rule to its account (7.3). */
  async record(sample: HealthSample): Promise<void> {
    const recorded = await this.#breakers.record(sample);
    await this.#afterRecord(recorded);
  }

  /**
   * Whether the breaker on this organization credential's account is open (7.3, 7.5). Once OPEN_MS has
   * passed it answers false to PROBES_AFTER_OPEN callers, whose work is the probe, and true to the
   * others until a sample on the account decides (Q69).
   */
  async orgAccountOpen(credentialId: CredentialId): Promise<boolean> {
    const gate = await this.#breakers.admit(orgBreakerKey(credentialId));
    return gate.gate === 'refuse';
  }

  /**
   * Whether the breaker on this organization credential's account is closed, without taking a probe
   * place: false while it is open or half-open (7.3; contracts QUESTIONS.md Q272). For a reader that
   * records no outcome, such as the keeper of an organization's trunks.
   */
  async orgAccountClosed(credentialId: CredentialId): Promise<boolean> {
    return (await this.#breakers.status(orgBreakerKey(credentialId))) === 'closed';
  }

  /** Where the platform account's breaker on this adapter stands, without taking a probe place. */
  platformBreakerStatus(dependency: Dependency, adapter: string): Promise<BreakerStatus> {
    return this.#breakers.status(platformBreakerKey(dependency, adapter));
  }

  /** The platform breakers of several adapters at once, keyed by adapter ID. */
  async platformBreakerStatuses(
    dependency: Dependency,
    adapters: readonly string[],
  ): Promise<Map<string, BreakerStatus>> {
    const keys = adapters.map((adapter) => platformBreakerKey(dependency, adapter));
    const statuses = await this.#breakers.statuses(keys);
    return new Map(adapters.map((adapter, i) => [adapter, statuses.get(keys[i] ?? '') ?? 'closed']));
  }

  /**
   * The gate, failing open: when the breakers can't be read (the database is down), the work runs and
   * the failure is logged, because refusing every call would turn a database blip into an outage of
   * every vendor (QUESTIONS.md Q5).
   */
  async #admit(key: string): ReturnType<Breakers['admit']> {
    try {
      return await this.#breakers.admit(key);
    } catch (error) {
      this.#logger?.error('failover: reading the breaker failed; letting the work through', {
        error: messageOf(error),
      });
      return { gate: 'pass' };
    }
  }

  /**
   * Records new work's outcome. A failure to record is logged and never replaces the work's own
   * result or error: the vendor call already happened (QUESTIONS.md Q5).
   */
  async #recordWork(
    dependency: Dependency,
    adapter: string,
    account: HealthAccount,
    failure: VendorFailureKind | null,
    started: number,
    message: string | null,
    version: number | undefined,
  ): Promise<void> {
    const ended = this.#now();
    const base = {
      dependency,
      adapter,
      account,
      latencyMs: Math.max(0, ended.getTime() - started),
      probe: false,
      at: ended,
    };
    const sample: HealthSample = failure === null ? { ...base, ok: true } : { ...base, ok: false, failure };
    try {
      await this.record(sample);
    } catch (error) {
      this.#logger?.error('failover: recording a vendor sample failed', {
        dependency,
        adapter,
        error: messageOf(error),
      });
    }
    if (account.kind === 'org' && (failure === 'auth' || failure === 'quota') && this.#credentialFailures) {
      try {
        await this.#credentialFailures.reportFailure(
          account.credentialId,
          failure,
          message ?? `the ${adapter} adapter reported ${failure}`,
          version,
        );
      } catch (error) {
        this.#logger?.error('failover: reporting a credential failure failed', { error: messageOf(error) });
      }
    }
  }

  async #afterRecord(recorded: Recorded): Promise<void> {
    if (recorded.opening === null) return;
    await sendAlerts(this.#alerts, this.#logger, recorded.opening, recorded.decision);
    const decision = recorded.decision;
    if (decision?.outcome === 'switched' && decision.to !== null) {
      await this.afterSwitch({
        dependency: decision.dependency,
        from: decision.from,
        to: decision.to,
        by: 'auto',
        kind: 'automatic',
        at: decision.at,
      });
    }
  }

  /**
   * Runs the dependency's switch effect once a switch has committed (7.3). The operator's routes call
   * it for `failover` and `switch-back`; an effect that throws is logged and paged, never undone.
   */
  afterSwitch(made: SwitchMade): Promise<void> {
    return runSwitchEffect(this.#effects, this.#alerts, this.#logger, made);
  }

  /**
   * The automatic switch (7.3; Q71, Q197), in the transaction that opened the platform breaker on
   * `from`: only when `from` is the binding's active adapter, its mode is `auto`, and its dependency
   * isn't switched only by an operator. New work moves to the first of `autoSwitchCandidates` (a later adapter, or on `search.index`
   * Postgres wherever it stands; contracts Q246) that is Ready, has a closed platform breaker and that an automatic switch may go to, if the capacity check
   * passes. Never back to an earlier adapter: switching back is the operator's.
   */
  async #switchFrom(tx: PlatformTransaction, opening: BreakerOpening): Promise<SwitchDecision | null> {
    const { dependency, adapter: from } = opening;
    const at = this.#now();
    const binding = await readBinding(tx, dependency, { lock: true });
    if (binding === null || binding.active !== from) return null;
    const decide = (outcome: SwitchDecision['outcome'], to: string | null): SwitchDecision => ({
      dependency,
      from,
      to,
      outcome,
      at,
    });
    if (binding.mode !== 'auto' || MANUAL_ONLY_DEPENDENCIES.includes(dependency)) return decide('manual_mode', null);
    let to: string | undefined;
    for (const id of autoSwitchCandidates(binding, from)) {
      if (binding.levels[id] !== 'ready') continue;
      if ((await Breakers.statusIn(tx, platformBreakerKey(dependency, id))) !== 'closed') continue;
      to = id;
      break;
    }
    if (to === undefined) return decide('no_ready_adapter', null);
    if (!(await this.#capacity({ dependency, from, to, tx }))) return decide('no_capacity', null);
    await switchBinding(tx, this.#events, binding, to, {
      by: 'auto',
      reason: `the breaker on ${from} opened (7.3)`,
      at,
      event: 'vendor.failover',
    });
    return decide('switched', to);
  }
}

/** Builds W1-FAIL for one process (VendorFailover). */
export function createFailover(options: VendorFailoverOptions): VendorFailover {
  return new VendorFailover(options);
}

/**
 * The DomainServices keys W1-FAIL implements (`failover`, `health`), as one VendorFailover so both
 * share its breakers; `breakers` is the same object, for W1-CRED's `credentialFor` (BreakerState).
 */
export function createFailoverServices(options: VendorFailoverOptions): {
  failover: Failover;
  health: HealthRecorder;
  breakers: BreakerStateContract;
} {
  const failover = createFailover(options);
  return { failover, health: failover, breakers: failover };
}

/**
 * The vendor whose organization credentials the adapter uses (engines, carriers, and text models and
 * embedders whose `vendor` isn't null: 7.5, Q17), or null.
 */
export function vendorOf(adapter: Adapter): Vendor | null {
  if (!('vendor' in adapter)) return null;
  const parsed = VendorSchema.safeParse(adapter.vendor);
  return parsed.success ? parsed.data : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
