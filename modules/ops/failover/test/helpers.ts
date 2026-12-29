// The test harness: W1-FAIL over a migrated test database, F5's real lookup over `ops.vendor_bindings`,
// and the contracts' fakes for everything else (AGENTS.md rule 3): adapters, the credential resolver
// and the event sink. Values are obviously fake; no real key appears anywhere.

import {
  type Adapter,
  BINDING_LOOKUP,
  type BillingProvider,
  type Binding,
  type Carrier,
  type CredentialBinding,
  type Dependency,
  type HealthSample,
  type Mailer,
  type OrgId,
  type SearchIndex,
  type TextModel,
  type Vendor,
  type VendorFailureKind,
  type VoiceEngine,
} from '@devresponse/voice-contracts';
import { FakeCredentialResolver, type FakeEventSink } from '@devresponse/voice-contracts/fakes';
import { FAILOVER_CONTRACT_ADAPTERS, type OrgCredentialSeed } from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { inModule, type PlatformTransaction, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { ModuleEventSink, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { type AdapterFactories, bindingStore, createAdapterLookup } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import type { FailoverAlerts, SwitchDecision, SwitchMade } from '../src/alerts.ts';
import { readBinding } from '../src/bindings.ts';
import type { BreakerOpening } from '../src/breakers.ts';
import { createFailover, type VendorFailover, type VendorFailoverOptions } from '../src/failover.ts';

/** A clock a test moves by hand. */
export class ManualClock {
  ms = Date.parse('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.ms);
  readonly nowMs = (): number => this.ms;
}

/** A logger that writes nothing. */
export const silentLogger: Logger = createLogger({ write: () => {} });

/** Adapters that remember the binding each was made with, so a test can tell (contracts Q4). */
export function contractAdapters(): {
  adapters: AdapterFactories;
  boundTo: (adapter: Adapter) => CredentialBinding | undefined;
} {
  const bound = new WeakMap<object, CredentialBinding | undefined>();
  const make =
    <A>(build: () => A) =>
    (bind: CredentialBinding | undefined): A => {
      const adapter = build();
      bound.set(adapter as object, bind);
      return adapter;
    };
  const byId = <A>(ids: readonly string[], build: (id: string) => A) =>
    Object.fromEntries(ids.map((id) => [id, make(() => build(id))]));
  const byVendor = <V, A>(vendors: Readonly<Record<string, V>>, build: (id: string, vendor: V) => A) =>
    Object.fromEntries(Object.entries(vendors).map(([id, vendor]) => [id, make(() => build(id, vendor))]));
  const adapters: AdapterFactories = {
    email: byId(
      FAILOVER_CONTRACT_ADAPTERS.email,
      (id): Mailer => ({ id, send: async () => undefined, check: async () => undefined }),
    ),
    'voice.outbound': byVendor(FAILOVER_CONTRACT_ADAPTERS['voice.outbound'], (id, vendor) =>
      stub<VoiceEngine>({ id, vendor }),
    ),
    'llm.jobs': byVendor(
      FAILOVER_CONTRACT_ADAPTERS['llm.jobs'],
      (id, vendor): TextModel => ({ id, vendor, complete: async () => 'fake reply', check: async () => undefined }),
    ),
    'carrier.numbers': byVendor(FAILOVER_CONTRACT_ADAPTERS['carrier.numbers'], (id, vendor) =>
      stub<Carrier>({ id, vendor }),
    ),
    payments: byId(FAILOVER_CONTRACT_ADAPTERS.payments, (id) => stub<BillingProvider>({ id })),
    'search.index': byId([...FAILOVER_CONTRACT_ADAPTERS['search.index'], 'kosha'], (id) => stub<SearchIndex>({ id })),
  };
  return { adapters, boundTo: (adapter) => bound.get(adapter) };
}

/** An adapter as withFailover sees it: only `id` and `vendor`. Tests never call its methods. */
function stub<A>(fields: { id: string; vendor?: Vendor | null }): A {
  return fields as unknown as A;
}

/** What an organization's owner saves at the vendor (7.5), with obviously fake values. */
export function seedFor(orgId: OrgId, vendor: Vendor): OrgCredentialSeed {
  switch (vendor) {
    case 'openai':
      return {
        orgId,
        vendor,
        projectId: `proj_${orgId}`,
        apiKey: `fake-key-${orgId}`,
        webhookSecret: `fake-whsec-${orgId}`,
      };
    case 'twilio':
      return {
        orgId,
        vendor,
        accountSid: `AC-fake-${orgId}`,
        apiKeySid: `SK-fake-${orgId}`,
        apiKeySecret: `fake-secret-${orgId}`,
        authToken: `fake-token-${orgId}`,
      };
    default:
      return { orgId, vendor, apiKey: `fake-key-${orgId}`, webhookSecret: null };
  }
}

/** Writes a binding as the operator does: one `ops.vendor_bindings` row per dependency (7.2). */
export async function writeBinding(db: Kysely<VoiceDatabase>, binding: Binding): Promise<void> {
  await withPlatform(db, async (tx) => {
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

/** The stored binding (7.2). Throws when the dependency has none. */
export async function storedBinding(db: Kysely<VoiceDatabase>, dependency: Dependency): Promise<Binding> {
  const binding = await withPlatform(db, (tx) => readBinding(tx, dependency));
  if (binding === null) throw new Error(`no binding for ${dependency}`);
  return binding;
}

/** Every vendor_health row, oldest first, as samples. */
export async function storedSamples(db: Kysely<VoiceDatabase>): Promise<HealthSample[]> {
  const rows = await withPlatform(db, (tx) =>
    inModule(tx, 'ops', (trx) => trx.selectFrom('ops.vendor_health').selectAll().orderBy('id').execute()),
  );
  return rows.map((row) => {
    const base = {
      dependency: row.dependency as Dependency,
      adapter: row.adapter,
      account:
        row.account_kind === 'default'
          ? ({ kind: 'default' } as const)
          : ({ kind: 'org', orgId: row.org_id ?? '', credentialId: row.credential_id ?? '' } as const),
      latencyMs: row.latency_ms,
      probe: row.probe,
      at: row.at,
    };
    return row.ok
      ? { ...base, ok: true as const }
      : { ...base, ok: false as const, failure: row.failure_kind as VendorFailureKind };
  });
}

/** Empties W1-FAIL's tables and the bindings, so each test starts clean (the file shares one database). */
export async function clearTables(db: Kysely<VoiceDatabase>): Promise<void> {
  await withPlatform(db, (tx: PlatformTransaction) =>
    inModule(tx, 'ops', async (handle) => {
      await handle.deleteFrom('ops.failover_breakers').execute();
      await handle.deleteFrom('ops.vendor_health').execute();
      await handle.deleteFrom('ops.vendor_bindings').execute();
      await handle.deleteFrom('ops.outbox').execute();
    }),
  );
}

/** The internal events the ops module published (ops.outbox), oldest first. */
export async function outboxEvents(
  db: Kysely<VoiceDatabase>,
  type?: string,
): Promise<Array<{ type: string; aggregate_id: string; payload: Record<string, unknown> }>> {
  return withPlatform(db, (tx) =>
    inModule(tx, 'ops', async (trx) => {
      let query = trx.selectFrom('ops.outbox').select(['type', 'aggregate_id', 'payload']).orderBy('id');
      if (type !== undefined) query = query.where('type', '=', type);
      const rows = await query.execute();
      return rows.map((row) => ({ ...row, payload: row.payload as Record<string, unknown> }));
    }),
  );
}

/** Alerts a test can read. */
export class RecordedAlerts implements FailoverAlerts {
  readonly openings: BreakerOpening[] = [];
  readonly decisions: SwitchDecision[] = [];
  /** Each failed switch effect: its dependency and error. */
  readonly effectFailures: Array<[string, string]> = [];
  effectFailed(made: SwitchMade, error: string): void {
    this.effectFailures.push([made.dependency, error]);
  }
  breakerOpened(opening: BreakerOpening): void {
    this.openings.push(opening);
  }
  switchDecided(decision: SwitchDecision): void {
    this.decisions.push(decision);
  }
}

/** One W1-FAIL wired for a test: the real lookup over `ops.vendor_bindings`, fakes for the rest. */
export interface Harness {
  clock: ManualClock;
  failover: VendorFailover;
  credentials: FakeCredentialResolver;
  events: FakeEventSink<PlatformTransaction>;
  alerts: RecordedAlerts;
  lookup: ReturnType<typeof createAdapterLookup>;
  boundTo: (adapter: Adapter) => CredentialBinding | undefined;
  capacity: { fits: boolean };
  /** Moves the clock and lets the lookup read the bindings again once its cache lifetime has passed. */
  advance(ms: number): Promise<void>;
  dispose(): void;
}

export async function createHarness(
  database: TestDatabaseHandle,
  options: {
    adapters?: AdapterFactories;
    credentialFailures?: VendorFailoverOptions['credentialFailures'];
    effects?: VendorFailoverOptions['effects'];
    capacity?: VendorFailoverOptions['capacity'];
    /** Another pool on the test database, such as a small one. */
    db?: Kysely<VoiceDatabase>;
  } = {},
): Promise<Harness> {
  const db = options.db ?? (await database.ready()).db;
  await clearTables(db);
  const clock = new ManualClock();
  const coded = contractAdapters();
  const adapters = options.adapters ?? coded.adapters;
  const boundTo = coded.boundTo;
  const lookup = createAdapterLookup({ store: bindingStore(db), adapters, now: clock.nowMs, logger: silentLogger });
  await lookup.start();
  const events = new ModuleEventSink<PlatformTransaction>({ now: clock.now });
  const alerts = new RecordedAlerts();
  const capacity = { fits: true };
  let failover: VendorFailover | null = null;
  const credentials = new FakeCredentialResolver({
    breakers: {
      orgAccountOpen: (credentialId) => {
        if (failover === null) throw new Error('the failover is not built yet');
        return failover.orgAccountOpen(credentialId);
      },
      orgAccountClosed: (credentialId) => {
        if (failover === null) throw new Error('the failover is not built yet');
        return failover.orgAccountClosed(credentialId);
      },
    },
    now: clock.now,
  });
  failover = createFailover({
    db,
    lookup,
    credentials,
    events,
    capacity: options.capacity ?? (async () => capacity.fits),
    alerts,
    logger: silentLogger,
    now: clock.now,
    ...(options.credentialFailures === undefined ? {} : { credentialFailures: options.credentialFailures }),
    ...(options.effects === undefined ? {} : { effects: options.effects }),
  });
  return {
    clock,
    failover,
    credentials,
    events,
    alerts,
    lookup,
    boundTo,
    capacity,
    advance: async (ms) => {
      clock.ms += ms;
      if (ms >= BINDING_LOOKUP.CACHE_TTL_MS) await lookup.refresh();
      else await lookup.refreshIfDue();
    },
    dispose: () => lookup.stop(),
  };
}
