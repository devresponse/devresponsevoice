// FakeAdapterLookup against adapterLookupContract, and FakeFailover with FakeHealthRecorder and
// FakeCredentialResolver against failoverContract (7.2, 7.3, 7.5, 10.6), wired both as the fake's
// header documents and with FakeFailover's own recorder; then the fakes' test controls.

import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import type { OrgId } from '../src/common.ts';
import { BINDING_LOOKUP, BREAKER_RULE } from '../src/constants.ts';
import {
  type FakeAdapterFactories,
  FakeAdapterLookup,
  FakeFailover,
  type FakeFailoverCapacityCheck,
  FakeHealthRecorder,
  fakeBinding,
} from '../src/fakes/adapter-lookup.ts';
import { FakeCredentialResolver } from '../src/fakes/credentials.ts';
import {
  ADAPTER_LOOKUP_CONTRACT_ADAPTERS,
  type AdapterLookupDriver,
  adapterLookupContract,
  FAILOVER_CONTRACT_ADAPTERS,
  type FailoverContractSubject,
  type FailoverDriver,
  failoverContract,
} from '../src/suites/adapter-lookup.ts';
import type { OrgCredentialSeed } from '../src/suites/credentials.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import type { BillingProvider } from '../src/vendors/billing-provider.ts';
import type { Carrier } from '../src/vendors/carrier.ts';
import type { Vendor } from '../src/vendors/credentials.ts';
import {
  AUTO_SWITCH_TARGETS,
  autoSwitchAllowed,
  autoSwitchCandidates,
  BindingSchema,
  type BreakerState,
  type Dependency,
  type HealthAccount,
  type HealthSample,
  MANUAL_ONLY_DEPENDENCIES,
} from '../src/vendors/dependency.ts';
import { VendorError, type VendorFailureKind } from '../src/vendors/errors.ts';
import type { Mailer } from '../src/vendors/mailer.ts';
import type { SearchIndex } from '../src/vendors/search-index.ts';
import type { TextModel } from '../src/vendors/text-model.ts';
import type { VoiceEngine } from '../src/vendors/voice-engine.ts';

const CACHE_MS = BINDING_LOOKUP.CACHE_TTL_MS;
const OPEN_MS = BREAKER_RULE.OPEN_MS;
const ATTEMPTS = BREAKER_RULE.MIN_ATTEMPTS;

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** Instances the suites created and haven't disposed of: every suite disposes of each one after its test. */
const undisposed = new Set<object>();

/** A suite instance whose disposal is seen. */
function tracked<S, D>(subject: S, driver: D): SuiteInstance<S, D> {
  const token = {};
  undisposed.add(token);
  return {
    subject,
    driver,
    dispose: () => {
      undisposed.delete(token);
    },
  };
}

afterAll(() => {
  expect(undisposed.size).toBe(0);
});

// Coded adapters: a new instance per lookup, so the lookup's boundTo tells each binding apart -----------

function mailer(id: string): Mailer {
  return { id, send: async () => undefined, check: async () => undefined };
}

function textModel(id: string, vendor: Vendor | null = null): TextModel {
  return { id, vendor, complete: async () => 'fake reply', check: async () => undefined };
}

/**
 * An engine as the failover suite sees it: only `id` and `vendor` (7.5), the fields withFailover
 * reads. The suite never calls an engine's methods, so the stub leaves them out.
 */
function engine(id: string, vendor: Vendor): VoiceEngine {
  const stub: { id: string; vendor: Vendor } = { id, vendor };
  return stub as unknown as VoiceEngine;
}

/** A carrier as the failover suite sees it: only `id` and `vendor` (7.5), like `engine`. */
function carrier(id: string, vendor: Vendor): Carrier {
  const stub: { id: string; vendor: Vendor } = { id, vendor };
  return stub as unknown as Carrier;
}

/** An adapter as the failover suite sees it where the vendor holds no organization credentials: only its `id`. */
function idOnly<A>(id: string): A {
  const stub: { id: string } = { id };
  return stub as unknown as A;
}

function factoriesOf<A>(ids: readonly string[], make: (id: string) => A): Record<string, () => A> {
  return Object.fromEntries(ids.map((id) => [id, () => make(id)]));
}

/** A factory per adapter ID, each adapter made with the vendor the suite gives it. */
function factoriesByVendor<V, A>(
  vendors: Readonly<Record<string, V>>,
  make: (id: string, vendor: V) => A,
): Record<string, () => A> {
  return Object.fromEntries(Object.entries(vendors).map(([id, vendor]) => [id, () => make(id, vendor)]));
}

const LOOKUP_ADAPTERS: FakeAdapterFactories = {
  email: factoriesOf(ADAPTER_LOOKUP_CONTRACT_ADAPTERS.email, mailer),
  'llm.jobs': factoriesOf(ADAPTER_LOOKUP_CONTRACT_ADAPTERS['llm.jobs'], (id) => textModel(id)),
};

const FAILOVER_ADAPTERS: FakeAdapterFactories = {
  email: factoriesOf(FAILOVER_CONTRACT_ADAPTERS.email, mailer),
  'voice.outbound': factoriesByVendor(FAILOVER_CONTRACT_ADAPTERS['voice.outbound'], engine),
  'llm.jobs': factoriesByVendor(FAILOVER_CONTRACT_ADAPTERS['llm.jobs'], textModel),
  'carrier.numbers': factoriesByVendor(FAILOVER_CONTRACT_ADAPTERS['carrier.numbers'], carrier),
  payments: factoriesOf(FAILOVER_CONTRACT_ADAPTERS.payments, (id) => idOnly<BillingProvider>(id)),
  'search.index': factoriesOf(FAILOVER_CONTRACT_ADAPTERS['search.index'], (id) => idOnly<SearchIndex>(id)),
};

/** What an organization's owner saves at the vendor (7.5), with obviously fake values. */
function seedFor(orgId: OrgId, vendor: Vendor): OrgCredentialSeed {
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
        accountSid: `AC-${orgId}`,
        apiKeySid: `SK-${orgId}`,
        apiKeySecret: `fake-secret-${orgId}`,
        authToken: `fake-token-${orgId}`,
      };
    default:
      return { orgId, vendor, apiKey: `fake-key-${orgId}`, webhookSecret: null };
  }
}

// Each fake passes its suite ----------------------------------------------------------------------------

adapterLookupContract('FakeAdapterLookup', {
  create: () => {
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({ bindings: [], adapters: LOOKUP_ADAPTERS, now: clock.now });
    const driver: AdapterLookupDriver = {
      setBinding: (binding) => lookup.setBinding(binding),
      advance: (ms) => clock.advance(ms),
      boundTo: (adapter) => lookup.boundTo(adapter),
      bindingReads: () => lookup.bindingReads,
    };
    return tracked(lookup, driver);
  },
});

/** The driver both failover runs share: the lookup's bindings, the clock, the resolver and the recorder. */
function failoverDriver(
  clock: ManualClock,
  lookup: FakeAdapterLookup,
  recorder: FakeHealthRecorder,
  credentials: FakeCredentialResolver,
): FailoverDriver {
  return {
    setBinding: (binding) => lookup.setBinding(binding),
    binding: (dependency) => lookup.binding(dependency),
    now: clock.now,
    advance: (ms) => clock.advance(ms),
    saveOrgCredential: (orgId, vendor) => credentials.save(seedFor(orgId, vendor)),
    samples: () => recorder.samples,
    setCapacityFits: (fits) => recorder.setCapacityFits(fits),
    boundTo: (adapter) => lookup.boundTo(adapter),
  };
}

failoverContract('FakeFailover, wired as its header documents', {
  create: () => {
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({ bindings: [], adapters: FAILOVER_ADAPTERS, now: clock.now });
    const recorder = new FakeHealthRecorder({ lookup, now: clock.now });
    const credentials = new FakeCredentialResolver({ breakers: recorder, now: clock.now });
    const failover = new FakeFailover({ lookup, recorder, credentials, now: clock.now });
    const subject: FailoverContractSubject = { failover, recorder, breakers: recorder };
    return tracked(subject, failoverDriver(clock, lookup, recorder, credentials));
  },
});

failoverContract('FakeFailover, with the recorder it makes itself', {
  create: () => {
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({ bindings: [], adapters: FAILOVER_ADAPTERS, now: clock.now });
    // The resolver reads the failover's breakers, which exist only once the failover does.
    const breakers: BreakerState = {
      orgAccountOpen: (credentialId) => failover.orgAccountOpen(credentialId),
      orgAccountClosed: (credentialId) => failover.orgAccountClosed(credentialId),
    };
    const credentials = new FakeCredentialResolver({ breakers, now: clock.now });
    const failover = new FakeFailover({ lookup, credentials, now: clock.now });
    const subject: FailoverContractSubject = { failover, recorder: failover.recorder, breakers: failover };
    return tracked(subject, failoverDriver(clock, lookup, failover.recorder, credentials));
  },
});

// The fakes' test controls --------------------------------------------------------------------------------

const DEFAULT_ACCOUNT: HealthAccount = { kind: 'default' };

function sampleAt(
  clock: ManualClock,
  adapter: string,
  outcome: 'ok' | VendorFailureKind,
  account: HealthAccount = DEFAULT_ACCOUNT,
  dependency: Dependency = 'email',
): HealthSample {
  const base = { dependency, adapter, account, latencyMs: 5, probe: false, at: clock.now() };
  return outcome === 'ok' ? { ...base, ok: true } : { ...base, ok: false, failure: outcome };
}

/** A lookup over the failover suite's adapters, the email binding given, and a recorder on the same clock. */
function platform(email: Parameters<typeof fakeBinding>[2] & { order?: readonly string[] } = {}): {
  clock: ManualClock;
  lookup: FakeAdapterLookup;
  recorder: FakeHealthRecorder;
} {
  const clock = new ManualClock();
  const { order = ['alpha', 'beta'], ...options } = email;
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('email', order, options), fakeBinding('voice.outbound', ['gpt-live', 'ultravox'])],
    adapters: FAILOVER_ADAPTERS,
    now: clock.now,
  });
  return { clock, lookup, recorder: new FakeHealthRecorder({ lookup, now: clock.now }) };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

describe('FakeAdapterLookup test controls', () => {
  it('builds a valid binding with fakeBinding, and refuses an inconsistent one (7.2, 7.4)', () => {
    expect(fakeBinding('email', ['alpha', 'beta', 'gamma'], { levels: { gamma: 'coded' } })).toEqual({
      dependency: 'email',
      order: ['alpha', 'beta', 'gamma'],
      levels: { alpha: 'live', beta: 'ready', gamma: 'coded' },
      mode: 'auto',
      active: 'alpha',
      switchedAt: null,
      switchedBy: null,
      reason: null,
    });
    expect(() => fakeBinding('email', ['alpha', 'beta'], { active: 'beta', levels: { alpha: 'live' } })).toThrow();
    expect(() => fakeBinding('email', ['alpha'], { active: 'beta' })).toThrow();
  });

  it('makes carrier.numbers manual, and refuses it in auto mode, in fakeBinding and the lookup (7.1)', () => {
    expect(fakeBinding('carrier.numbers', ['twilio', 'telnyx']).mode).toBe('manual');
    expect(() => fakeBinding('carrier.numbers', ['twilio', 'telnyx'], { mode: 'auto' })).toThrow();
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('carrier.numbers', ['twilio', 'telnyx'])],
      adapters: FAILOVER_ADAPTERS,
    });
    expect(lookup.adapterFor('carrier.numbers').id).toBe('twilio');
    expect(() => lookup.setBinding({ ...lookup.binding('carrier.numbers'), mode: 'auto' })).toThrow();
    expect(lookup.binding('carrier.numbers').mode).toBe('manual');
  });

  it('makes payments manual too: only an operator moves new checkouts (7.1 "Payments: Operator")', () => {
    expect(MANUAL_ONLY_DEPENDENCIES).toEqual(['carrier.numbers', 'payments']);
    expect(fakeBinding('payments', ['stripe', 'authorizenet']).mode).toBe('manual');
    expect(() => fakeBinding('payments', ['stripe', 'authorizenet'], { mode: 'auto' })).toThrow();
    const manual = fakeBinding('payments', ['stripe', 'authorizenet']);
    expect(BindingSchema.safeParse({ ...manual, mode: 'auto' }).success).toBe(false);
    expect(autoSwitchAllowed('payments', 'authorizenet')).toBe(false);
    expect(autoSwitchAllowed('carrier.numbers', 'telnyx')).toBe(false);
  });

  it('lists where an automatic switch may go: later adapters only, and on search.index Postgres wherever it stands (7.3; Q246)', () => {
    const order = { dependency: 'email', order: ['alpha', 'beta', 'gamma'] } as const;
    expect(autoSwitchCandidates(order, 'alpha')).toEqual(['beta', 'gamma']);
    expect(autoSwitchCandidates(order, 'beta')).toEqual(['gamma']);
    expect(autoSwitchCandidates(order, 'gamma')).toEqual([]);
    expect(autoSwitchCandidates(order, 'delta')).toEqual([]);
    const search = { dependency: 'search.index', order: ['postgres', 'turbopuffer', 'kosha'] } as const;
    expect(autoSwitchCandidates(search, 'turbopuffer')).toEqual(['postgres']);
    expect(autoSwitchCandidates(search, 'kosha')).toEqual(['postgres']);
    expect(autoSwitchCandidates(search, 'postgres')).toEqual([]);
    expect(autoSwitchCandidates({ dependency: 'payments', order: ['stripe', 'authorizenet'] }, 'stripe')).toEqual([]);
    expect(autoSwitchCandidates({ dependency: 'carrier.numbers', order: ['twilio', 'telnyx'] }, 'twilio')).toEqual([]);
  });

  it('lets an automatic switch move search.index only back to Postgres (7.1 "To an external index: operator")', async () => {
    expect(AUTO_SWITCH_TARGETS['search.index']).toEqual(['postgres']);
    expect(autoSwitchAllowed('search.index', 'postgres')).toBe(true);
    expect(autoSwitchAllowed('search.index', 'turbopuffer')).toBe(false);
    expect(autoSwitchAllowed('email', 'beta')).toBe(true);
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('search.index', ['postgres', 'turbopuffer'])],
      adapters: FAILOVER_ADAPTERS,
      now: clock.now,
    });
    const recorder = new FakeHealthRecorder({ lookup, now: clock.now });
    recorder.trip({ dependency: 'search.index', adapter: 'postgres', account: DEFAULT_ACCOUNT });
    expect(lookup.binding('search.index').active).toBe('postgres');
    expect(recorder.switchDecisions).toEqual([
      { dependency: 'search.index', from: 'postgres', to: null, outcome: 'no_ready_adapter', at: clock.now() },
    ]);
    const external = new FakeAdapterLookup({
      bindings: [fakeBinding('search.index', ['turbopuffer', 'postgres'])],
      adapters: FAILOVER_ADAPTERS,
      now: clock.now,
    });
    new FakeHealthRecorder({ lookup: external, now: clock.now }).trip({
      dependency: 'search.index',
      adapter: 'turbopuffer',
      account: DEFAULT_ACCOUNT,
    });
    expect(external.binding('search.index')).toMatchObject({ active: 'postgres', switchedBy: 'auto' });
  });

  it('refuses a binding naming an adapter that is not coded, and two bindings for one dependency (7.2, 7.4)', () => {
    const coded = { adapters: FAILOVER_ADAPTERS };
    expect(() => new FakeAdapterLookup({ ...coded, bindings: [fakeBinding('email', ['alpha', 'delta'])] })).toThrow();
    expect(
      () =>
        new FakeAdapterLookup({
          ...coded,
          bindings: [fakeBinding('email', ['alpha']), fakeBinding('email', ['beta'])],
        }),
    ).toThrow();
    const lookup = new FakeAdapterLookup({ ...coded, bindings: [] });
    expect(() => lookup.setBinding(fakeBinding('email', ['delta']))).toThrow();
    expect(() => lookup.adapterFor('email')).toThrow();
    expect(() => lookup.binding('email')).toThrow();
  });

  it("refuses a factory whose adapter's ID is not the one it is coded under (7.4)", () => {
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', ['alpha'])],
      adapters: { email: { alpha: () => mailer('beta') } },
    });
    expect(() => lookup.adapterFor('email')).toThrow();
  });

  it('switchTo writes the switch as the operator does, and lookups see it once their copy expires (7.2)', () => {
    const { clock, lookup } = platform({ order: ['alpha', 'beta', 'gamma'] });
    expect(lookup.adapterFor('email').id).toBe('alpha');
    const switched = lookup.switchTo('email', 'beta', { by: 'user_ops', reason: 'drill' });
    expect(switched).toMatchObject({
      active: 'beta',
      levels: { alpha: 'ready', beta: 'live', gamma: 'ready' },
      switchedBy: 'user_ops',
      reason: 'drill',
    });
    expect(switched.switchedAt).toEqual(clock.now());
    clock.advance(CACHE_MS - 1);
    expect(lookup.adapterFor('email').id).toBe('alpha');
    clock.advance(1);
    expect(lookup.adapterFor('email').id).toBe('beta');
    expect(() => lookup.switchTo('email', 'delta', { by: 'auto', reason: null })).toThrow();
  });

  it('counts binding reads, at most one per dependency per 5 seconds (7.2)', () => {
    const { clock, lookup } = platform();
    lookup.adapterFor('email');
    lookup.adapters('email');
    lookup.adapterFor('voice.outbound');
    expect(lookup.bindingReads).toBe(2);
    lookup.adapter('email', 'beta');
    expect(lookup.bindingReads).toBe(2);
    clock.advance(CACHE_MS);
    lookup.adapterFor('email');
    expect(lookup.bindingReads).toBe(3);
  });

  it('returns copies of the stored binding', () => {
    const { lookup } = platform();
    const copy = lookup.binding('email');
    copy.order.push('gamma');
    copy.levels.alpha = 'coded';
    expect(lookup.binding('email')).toMatchObject({
      order: ['alpha', 'beta'],
      levels: { alpha: 'live', beta: 'ready' },
    });
  });

  it('records every lookup with how it was bound (Q4)', () => {
    const { clock, lookup } = platform();
    lookup.adapterFor('email', { orgId: 'org_a' });
    lookup.adapter('email', 'beta');
    lookup.adapters('voice.outbound');
    expect(lookup.lookups).toEqual([
      { method: 'adapterFor', dependency: 'email', id: 'alpha', bind: { orgId: 'org_a' }, at: clock.now() },
      { method: 'adapter', dependency: 'email', id: 'beta', bind: undefined, at: clock.now() },
      { method: 'adapters', dependency: 'voice.outbound', id: null, bind: undefined, at: clock.now() },
    ]);
  });
});

describe('FakeHealthRecorder test controls', () => {
  const alpha = { dependency: 'email', adapter: 'alpha', account: DEFAULT_ACCOUNT } as const;

  it('reports a breaker closed, open, then half-open, and closes it on the next good sample (7.3)', async () => {
    const { clock, recorder } = platform({ mode: 'manual' });
    expect(recorder.breakerStatus(alpha)).toBe('closed');
    for (let i = 0; i < ATTEMPTS; i += 1) await recorder.record(sampleAt(clock, 'alpha', 'unavailable'));
    const openedAt = clock.now();
    expect(recorder.breakerStatus(alpha)).toBe('open');
    clock.advance(OPEN_MS - 1);
    await recorder.record(sampleAt(clock, 'alpha', 'ok'));
    expect(recorder.breakerStatus(alpha)).toBe('open');
    clock.advance(1);
    expect(recorder.breakerStatus(alpha)).toBe('half_open');
    await recorder.record(sampleAt(clock, 'alpha', 'ok'));
    expect(recorder.breakerStatus(alpha)).toBe('closed');
    expect(recorder.openings).toEqual([{ ...alpha, account: { kind: 'default' }, at: openedAt }]);
  });

  it('records why each opening on the active adapter moved new work or paged the operator (7.3)', async () => {
    const auto = platform();
    auto.recorder.trip(alpha);
    expect(auto.recorder.switchDecisions).toEqual([
      { dependency: 'email', from: 'alpha', to: 'beta', outcome: 'switched', at: auto.clock.now() },
    ]);
    expect(auto.lookup.binding('email')).toMatchObject({ active: 'beta', switchedBy: 'auto' });

    const manual = platform({ mode: 'manual' });
    manual.recorder.trip(alpha);
    expect(manual.recorder.switchDecisions.map((decision) => decision.outcome)).toEqual(['manual_mode']);

    const coded = platform({ levels: { beta: 'coded' } });
    coded.recorder.trip(alpha);
    expect(coded.recorder.switchDecisions.map((decision) => decision.outcome)).toEqual(['no_ready_adapter']);

    const full = platform();
    const asked: FakeFailoverCapacityCheck[] = [];
    full.recorder.setCapacityFits((check) => {
      asked.push(check);
      return false;
    });
    full.recorder.trip(alpha);
    expect(asked).toEqual([{ dependency: 'email', from: 'alpha', to: 'beta' }]);
    expect(full.recorder.switchDecisions.map((decision) => decision.outcome)).toEqual(['no_capacity']);
    expect(full.lookup.binding('email').active).toBe('alpha');
  });

  it('skips a Ready adapter whose own breaker is open when it switches (7.3)', () => {
    const { recorder, lookup } = platform({ order: ['alpha', 'beta', 'gamma'] });
    recorder.trip({ ...alpha, adapter: 'beta' });
    recorder.trip(alpha);
    expect(lookup.binding('email').active).toBe('gamma');
  });

  it("never moves a binding for an adapter that isn't active or for an organization account (7.3)", () => {
    const { recorder, lookup } = platform();
    recorder.trip({ ...alpha, adapter: 'beta' });
    recorder.trip({
      dependency: 'voice.outbound',
      adapter: 'gpt-live',
      account: { kind: 'org', orgId: 'org_a', credentialId: 'cred_a' },
    });
    expect(recorder.openings).toHaveLength(2);
    expect(recorder.switchDecisions).toEqual([]);
    expect(lookup.binding('email').active).toBe('alpha');
    expect(lookup.binding('voice.outbound').active).toBe('gpt-live');
  });

  it('opens breakers without a lookup, and switches nothing (7.3)', () => {
    const recorder = new FakeHealthRecorder();
    recorder.trip(alpha);
    expect(recorder.breakerStatus(alpha)).toBe('open');
    expect(recorder.switchDecisions).toEqual([]);
  });

  it('lets one caller through as the probe of an organization account, and frees its place after 5 minutes without an outcome (7.3)', async () => {
    const { clock, recorder } = platform();
    const account: HealthAccount = { kind: 'org', orgId: 'org_a', credentialId: 'cred_a' };
    for (let i = 0; i < ATTEMPTS; i += 1) {
      await recorder.record(sampleAt(clock, 'gpt-live', 'quota', account, 'voice.outbound'));
    }
    expect(await recorder.orgAccountOpen('cred_a')).toBe(true);
    clock.advance(OPEN_MS);
    expect(await recorder.orgAccountOpen('cred_a')).toBe(false);
    expect(await recorder.orgAccountOpen('cred_a')).toBe(true);
    clock.advance(OPEN_MS);
    expect(await recorder.orgAccountOpen('cred_a')).toBe(false);
  });

  it("opens an organization account's breaker at its first quota failure, and a platform account's only by the rule (7.3; Q6)", async () => {
    const { clock, recorder, lookup } = platform({ mode: 'manual' });
    const account: HealthAccount = { kind: 'org', orgId: 'org_a', credentialId: 'cred_a' };
    const own = { dependency: 'voice.outbound', adapter: 'gpt-live', account } as const;
    await recorder.record(sampleAt(clock, 'gpt-live', 'quota', account, 'voice.outbound'));
    expect(recorder.breakerStatus(own)).toBe('open');
    expect(recorder.openings).toEqual([{ ...own, account, at: clock.now() }]);
    expect(recorder.switchDecisions).toEqual([]);
    expect(lookup.binding('voice.outbound').active).toBe('gpt-live');

    const other: HealthAccount = { kind: 'org', orgId: 'org_b', credentialId: 'cred_b' };
    for (const kind of ['unavailable', 'timeout', 'rate_limited', 'auth'] as const) {
      await recorder.record(sampleAt(clock, 'gpt-live', kind, other, 'voice.outbound'));
    }
    expect(recorder.breakerStatus({ ...own, account: other })).toBe('closed');

    for (let i = 0; i < ATTEMPTS - 1; i += 1) await recorder.record(sampleAt(clock, 'alpha', 'quota'));
    expect(recorder.breakerStatus(alpha)).toBe('closed');
    await recorder.record(sampleAt(clock, 'alpha', 'quota'));
    expect(recorder.breakerStatus(alpha)).toBe('open');
  });

  it('refuses a failed sample that names no failure, and keeps copies of the samples (7.3)', async () => {
    const { clock, recorder } = platform();
    // A failed sample with no failure kind, as an untyped caller could send it.
    const unnamed = { ...sampleAt(clock, 'alpha', 'ok'), ok: false } as unknown as HealthSample;
    expect(await caught(recorder.record(unnamed))).toBeInstanceOf(TypeError);
    await recorder.record(sampleAt(clock, 'alpha', 'timeout'));
    const [first] = recorder.samples;
    if (first !== undefined) first.adapter = 'changed';
    expect(recorder.samples).toEqual([sampleAt(clock, 'alpha', 'timeout')]);
  });
});

describe('FakeFailover test controls', () => {
  it('tells the caller how long an open breaker stays open (7.3)', async () => {
    const { clock, lookup, recorder } = platform({ mode: 'manual' });
    const failover = new FakeFailover({ lookup, recorder, now: clock.now });
    recorder.trip({ dependency: 'email', adapter: 'alpha', account: DEFAULT_ACCOUNT });
    clock.advance(1_000);
    const error = await caught(failover.withFailover('email', async () => 'sent'));
    expect(error).toBeInstanceOf(VendorError);
    expect(error).toMatchObject({ kind: 'unavailable', adapter: 'alpha', retryAfterMs: OPEN_MS - 1_000 });
    expect(failover.samples).toEqual([]);
  });

  it('tells the caller refused during a probe how long the probe holds its place at most (7.3)', async () => {
    const { clock, lookup, recorder } = platform({ mode: 'manual' });
    const failover = new FakeFailover({ lookup, recorder, now: clock.now });
    recorder.trip({ dependency: 'email', adapter: 'alpha', account: DEFAULT_ACCOUNT });
    clock.advance(OPEN_MS);
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const probing = failover.withFailover('email', async () => held);
    clock.advance(2_000);
    const error = await caught(failover.withFailover('email', async () => 'sent'));
    expect(error).toMatchObject({ kind: 'unavailable', adapter: 'alpha', retryAfterMs: OPEN_MS - 2_000 });
    finish();
    await probing;
    expect(recorder.breakerStatus({ dependency: 'email', adapter: 'alpha', account: DEFAULT_ACCOUNT })).toBe('closed');
  });

  it("frees the probe's place when the work fails with something other than a vendor error (7.3)", async () => {
    const { clock, lookup, recorder } = platform({ mode: 'manual' });
    const failover = new FakeFailover({ lookup, recorder, now: clock.now });
    recorder.trip({ dependency: 'email', adapter: 'alpha', account: DEFAULT_ACCOUNT });
    clock.advance(OPEN_MS);
    const bug = new Error('a bug in the work');
    expect(
      await caught(
        failover.withFailover('email', async () => {
          throw bug;
        }),
      ),
    ).toBe(bug);
    expect(await failover.withFailover('email', async (adapter) => adapter.id)).toBe('alpha');
    expect(recorder.breakerStatus({ dependency: 'email', adapter: 'alpha', account: DEFAULT_ACCOUNT })).toBe('closed');
  });

  it("needs the credentials option for an organization's work on an engine, not on other adapters (7.5)", async () => {
    const { clock, lookup } = platform();
    const failover = new FakeFailover({ lookup, now: clock.now });
    expect(await caught(failover.withFailover('voice.outbound', async () => 'ran', { orgId: 'org_a' }))).toBeInstanceOf(
      Error,
    );
    expect(await failover.withFailover('email', async (adapter) => adapter.id, { orgId: 'org_a' })).toBe('alpha');
  });

  it("binds an organization's engine to exactly its credential, after asking the lookup for the organization's (7.5; Q4)", async () => {
    const { clock, lookup, recorder } = platform();
    const credentials = new FakeCredentialResolver({ breakers: recorder, now: clock.now });
    const saved = credentials.save(seedFor('org_a', 'openai'));
    const failover = new FakeFailover({ lookup, recorder, credentials, now: clock.now });
    await failover.withFailover('voice.outbound', async () => 'ran', { orgId: 'org_a' });
    const [picked, bound] = lookup.lookups;
    expect(picked).toMatchObject({
      method: 'adapterFor',
      dependency: 'voice.outbound',
      id: 'gpt-live',
      bind: { orgId: 'org_a' },
    });
    expect(bound).toMatchObject({ method: 'adapter', dependency: 'voice.outbound', id: 'gpt-live' });
    const bind = bound?.bind;
    expect(bind !== undefined && 'credential' in bind ? bind.credential.id : null).toBe(saved.id);
  });

  it('binds an adapter whose vendor is null to the organization, and records its work on the default account (7.5; Q17)', async () => {
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('llm.jobs', ['anthropic', 'openai'])],
      adapters: FAILOVER_ADAPTERS,
      now: clock.now,
    });
    const credentials = new FakeCredentialResolver({ now: clock.now });
    credentials.save(seedFor('org_a', 'openai'));
    const failover = new FakeFailover({ lookup, credentials, now: clock.now });
    expect(await failover.withFailover('llm.jobs', async (adapter) => adapter.id, { orgId: 'org_a' })).toBe(
      'anthropic',
    );
    expect(lookup.lookups.map((record) => [record.method, record.id, record.bind])).toEqual([
      ['adapterFor', 'anthropic', { orgId: 'org_a' }],
    ]);
    expect(failover.samples.map((sample) => sample.account)).toEqual([DEFAULT_ACCOUNT]);
  });

  it('switches the lookup it was given with the recorder it makes itself (7.3)', async () => {
    const { clock, lookup } = platform();
    const failover = new FakeFailover({ lookup, now: clock.now });
    for (let i = 0; i < ATTEMPTS; i += 1) {
      await caught(
        failover.withFailover('email', async (adapter) => {
          throw new VendorError({ kind: 'unavailable', adapter: adapter.id, message: 'down' });
        }),
      );
    }
    expect(lookup.binding('email').active).toBe('beta');
    expect(failover.samples).toHaveLength(ATTEMPTS);
    expect(failover.recorder.switchDecisions.map((decision) => decision.outcome)).toEqual(['switched']);
  });
});
