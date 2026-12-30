// The AdapterLookup and Failover contracts (7.2, 7.3, 10.6; Q4). F5's `adapterFor` passes
// adapterLookupContract; W1-FAIL's `withFailover`, HealthRecorder and BreakerState pass
// failoverContract ("every rule in 7.3 has a test"). FakeAdapterLookup and FakeFailover pass both in
// test/adapter-lookup.test.ts. Each test states one rule, with its design section.
//
// The suites use only the interfaces and a driver, which does what they can't express: write a
// binding as the operator does, move the clock, save an organization's credential, read the samples
// recorded and the binding after an automatic switch, and tell how an adapter was bound.

import { describe, expect } from '@devresponse/voice-testing';
import type { OrgId } from '../common.ts';
import { BINDING_LOOKUP, BREAKER_RULE, SYNTHETIC_PROBES } from '../constants.ts';
import { type Credential, OwnCarrierUnavailableError, Secret, type Vendor } from '../vendors/credentials.ts';
import {
  type Adapter,
  type AdapterLevel,
  type AdapterLookup,
  type Binding,
  type BindingMode,
  type BreakerState,
  type CredentialBinding,
  type Dependency,
  type Failover,
  type HealthAccount,
  type HealthRecorder,
  type HealthSample,
  MANUAL_ONLY_DEPENDENCIES,
} from '../vendors/dependency.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

const CACHE_MS = BINDING_LOOKUP.CACHE_TTL_MS;
const OPEN_MS = BREAKER_RULE.OPEN_MS;
const WINDOW_MS = BREAKER_RULE.WINDOW_MS;
const ATTEMPTS = BREAKER_RULE.MIN_ATTEMPTS;
/** The fewest vendor-side failures among ATTEMPTS attempts that open a breaker (7.3). */
const FAILURES_TO_OPEN = Math.ceil(ATTEMPTS * BREAKER_RULE.MIN_FAILURE_RATIO);
/** Failed probes in a row on the platform's own account that open its breaker with no traffic (7.3; review item 63). */
const FAILED_PROBES = BREAKER_RULE.FAILED_PROBES_IN_A_ROW;
const SECOND_MS = 1_000;
const API_CHECK_MS = SYNTHETIC_PROBES.API_CHECK_INTERVAL_MS;
const LIVE_PATH_MS = SYNTHETIC_PROBES.LIVE_PATH_INTERVAL_MS;
/** The most probes one adapter gets within one breaker window (13.4): its API checks and its test calls. */
const PROBES_PER_WINDOW_AT_MOST = Math.ceil(WINDOW_MS / API_CHECK_MS) + Math.ceil(WINDOW_MS / LIVE_PATH_MS);
/** How long the suite's outage with no traffic lasts: an hour, the longest rhythm in 13.4. */
const PROBE_OUTAGE_MS = SYNTHETIC_PROBES.READY_FALLBACK_INTERVAL_MS;

// adapterLookupContract (7.2, F5) -----------------------------------------------------------------------

/**
 * The adapters `create` must code for adapterLookupContract (7.4): for each dependency, adapters whose
 * `id` is each name, such as fakes. The suite writes the bindings itself, with `driver.setBinding`.
 */
export const ADAPTER_LOOKUP_CONTRACT_ADAPTERS: {
  readonly email: readonly string[];
  readonly 'llm.jobs': readonly string[];
} = {
  email: ['alpha', 'beta', 'gamma'],
  'llm.jobs': ['alpha', 'beta'],
};

/**
 * adapterLookupContract's optional features (README "Optional features"; SkipOption). An
 * implementation that can't give one lists it in `skip`, and its tests are reported as skipped.
 * - `binding-reads`: `bindingReads`, to show the 5-second cache by counting reads of the binding
 *   store (7.2). A lookup whose store the harness can't watch skips it.
 */
export type AdapterLookupFeature = 'binding-reads';

/** What adapterLookupContract needs beyond AdapterLookup, bound to the subject (7.2, Q4). */
export interface AdapterLookupDriver {
  /** Writes a binding to the store the subject reads (7.2), as the operator's or W1-FAIL's automatic switch does. */
  setBinding(binding: Binding): unknown;
  /** Moves the subject's clock forward, past its binding cache (7.2). */
  advance(ms: number): unknown;
  /**
   * The CredentialBinding the subject made this adapter with (7.5, Q4): `{ orgId }`, `{ credential }`,
   * or undefined for the operator's default.
   */
  boundTo(adapter: Adapter): CredentialBinding | undefined;
  /** Feature `binding-reads`: how many times the subject has read the binding store (7.2). */
  bindingReads?(): Awaitable<number>;
}

/** How adapterLookupContract reaches the lookup under test (10.6), and the features it can't give. */
export interface AdapterLookupContractOptions extends SkipOption<AdapterLookupFeature> {
  /** A fresh lookup that codes ADAPTER_LOOKUP_CONTRACT_ADAPTERS, and its driver, for every test. */
  create: CreateInstance<AdapterLookup, AdapterLookupDriver>;
}

type LookupInstance = SuiteInstance<AdapterLookup, AdapterLookupDriver>;

const LOOKUP_ORG = 'org_lookup_contract';

/** Registers the AdapterLookup contract's tests (7.2, 7.4, 7.5, 10.6; Q4) for the lookup `create` makes. */
export function adapterLookupContract(subject: string, options: AdapterLookupContractOptions): void {
  /** One test on a fresh instance, disposed of after it; skipped when its feature is in `options.skip`. */
  const test = (
    title: string,
    body: (instance: LookupInstance) => Promise<void>,
    feature: AdapterLookupFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };
  /** The suite's starting bindings, read by the subject once its cache has expired. */
  const start = async ({ driver }: LookupInstance): Promise<void> => {
    await driver.setBinding(bindingOf('email', ['alpha', 'beta']));
    await driver.setBinding(bindingOf('llm.jobs', ['alpha', 'beta']));
    await driver.advance(CACHE_MS);
  };

  describe(`AdapterLookup contract: ${subject}`, () => {
    test("returns the binding's active adapter for new work (7.2, 10.6)", async (instance) => {
      await start(instance);
      expect(instance.subject.adapterFor('email').id).toBe('alpha');
      expect(instance.subject.adapterFor('llm.jobs').id).toBe('alpha');
    });

    test('reaches new lookups with a switched binding within 5 seconds (7.2, F5)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      expect(subject.adapterFor('email').id).toBe('alpha');
      await driver.setBinding(bindingOf('email', ['alpha', 'beta'], { active: 'beta' }));
      await driver.advance(CACHE_MS);
      expect(subject.adapterFor('email').id).toBe('beta');
      expect(levelsOf(subject.adapters('email'))).toEqual([
        ['alpha', 'ready'],
        ['beta', 'live'],
      ]);
    });

    test("keeps each dependency's binding apart (7.2)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      await driver.setBinding(bindingOf('email', ['alpha', 'beta'], { active: 'beta' }));
      await driver.advance(CACHE_MS);
      expect(subject.adapterFor('email').id).toBe('beta');
      expect(subject.adapterFor('llm.jobs').id).toBe('alpha');
    });

    test('returns a named adapter, active or not, for an ID read from data (7.1, 14.2; Q4)', async (instance) => {
      const { subject } = instance;
      await start(instance);
      expect(subject.adapter('email', 'beta')?.id).toBe('beta');
      expect(subject.adapter('email', 'alpha')?.id).toBe('alpha');
      expect(subject.adapter('email', 'gamma')?.id).toBe('gamma');
    });

    test('returns null for an adapter that is not coded (Q4)', async (instance) => {
      const { subject } = instance;
      await start(instance);
      expect(subject.adapter('email', 'delta')).toBeNull();
      expect(subject.adapter('llm.jobs', 'gamma')).toBeNull();
      expect(subject.adapter('email', 'toString')).toBeNull();
    });

    test("lists the binding's adapters in its order, with their levels (7.2, 7.4, 13.4)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      await driver.setBinding(
        bindingOf('email', ['beta', 'alpha', 'gamma'], { active: 'alpha', levels: { beta: 'ready', gamma: 'coded' } }),
      );
      await driver.advance(CACHE_MS);
      const listed = subject.adapters('email');
      expect(levelsOf(listed)).toEqual([
        ['beta', 'ready'],
        ['alpha', 'live'],
        ['gamma', 'coded'],
      ]);
      for (const entry of listed) expect(entry.adapter.id).toBe(entry.id);
    });

    test('binds the adapter for new work to the organization (7.5; Q4)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      expect(describeBinding(driver.boundTo(subject.adapterFor('email', { orgId: LOOKUP_ORG })))).toBe(
        `org:${LOOKUP_ORG}`,
      );
      expect(describeBinding(driver.boundTo(subject.adapterFor('llm.jobs', { orgId: LOOKUP_ORG })))).toBe(
        `org:${LOOKUP_ORG}`,
      );
    });

    test('binds a named adapter to exactly the credential given (7.5 Per call; Q4)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = contractCredential();
      const adapter = subject.adapter('email', 'beta', { credential });
      expect(adapter).not.toBeNull();
      if (adapter !== null) expect(describeBinding(driver.boundTo(adapter))).toBe(describeBinding({ credential }));
      const named = subject.adapter('email', 'gamma', { orgId: LOOKUP_ORG });
      expect(named).not.toBeNull();
      if (named !== null) expect(describeBinding(driver.boundTo(named))).toBe(`org:${LOOKUP_ORG}`);
    });

    test("binds to the operator's default when no binding is given (7.5; Q4)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      expect(describeBinding(driver.boundTo(subject.adapterFor('email')))).toBe('default');
      const named = subject.adapter('email', 'beta');
      expect(named).not.toBeNull();
      if (named !== null) expect(describeBinding(driver.boundTo(named))).toBe('default');
      for (const entry of subject.adapters('email'))
        expect(describeBinding(driver.boundTo(entry.adapter))).toBe('default');
    });

    test('binds every listed adapter as asked (7.5; Q4)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      for (const entry of subject.adapters('email', { orgId: LOOKUP_ORG })) {
        expect(describeBinding(driver.boundTo(entry.adapter))).toBe(`org:${LOOKUP_ORG}`);
      }
      const credential = contractCredential();
      for (const entry of subject.adapters('email', { credential })) {
        expect(describeBinding(driver.boundTo(entry.adapter))).toBe(describeBinding({ credential }));
      }
    });

    test(
      'reads the binding at most once per dependency within 5 seconds (7.2)',
      async (instance) => {
        const { subject, driver } = instance;
        const reads = driverMethod(driver, 'bindingReads');
        await start(instance);
        subject.adapterFor('email');
        const before = await reads();
        subject.adapterFor('email');
        subject.adapterFor('email', { orgId: LOOKUP_ORG });
        subject.adapters('email');
        await driver.advance(CACHE_MS - SECOND_MS);
        subject.adapterFor('email');
        expect(await reads()).toBe(before);
      },
      'binding-reads',
    );

    test(
      'reads the binding again once 5 seconds have passed (7.2)',
      async (instance) => {
        const { subject, driver } = instance;
        const reads = driverMethod(driver, 'bindingReads');
        await start(instance);
        subject.adapterFor('email');
        const before = await reads();
        await driver.advance(CACHE_MS);
        subject.adapterFor('email');
        expect(await reads()).toBeGreaterThan(before);
      },
      'binding-reads',
    );
  });
}

// failoverContract (7.3, W1-FAIL) -------------------------------------------------------------------------

/**
 * The adapters `create` must code for failoverContract (7.4). The suite writes the bindings itself.
 * - `email`: adapters whose vendor holds no organization credentials: any Mailer with that `id`.
 * - `voice.outbound`: engines whose `vendor` is the one given, which holds organization credentials (7.5).
 * - `llm.jobs`: text models whose `vendor` is the one given: `openai` runs an organization's jobs on its
 *   own key, and `anthropic`, whose vendor is null, on the platform's (7.5; Q17).
 * - `carrier.numbers`: carriers whose `vendor` is the one given. Only an operator moves new numbers (7.1).
 * - `payments`: billing providers with that `id`. Only an operator moves new checkouts (7.1).
 * - `search.index`: search indexes with that `id`. An automatic switch moves searches back to
 *   Postgres, and never from Postgres to an external index (7.1; AUTO_SWITCH_TARGETS).
 */
export const FAILOVER_CONTRACT_ADAPTERS: {
  readonly email: readonly string[];
  readonly 'voice.outbound': Readonly<Record<'gpt-live' | 'ultravox', Vendor>>;
  readonly 'llm.jobs': Readonly<Record<'openai' | 'anthropic', Vendor | null>>;
  readonly 'carrier.numbers': Readonly<Record<'twilio' | 'telnyx', Vendor>>;
  readonly payments: readonly string[];
  readonly 'search.index': readonly string[];
} = {
  email: ['alpha', 'beta', 'gamma'],
  'voice.outbound': { 'gpt-live': 'openai', ultravox: 'ultravox' },
  'llm.jobs': { openai: 'openai', anthropic: null },
  'carrier.numbers': { twilio: 'twilio', telnyx: 'telnyx' },
  payments: ['stripe', 'authorizenet'],
  'search.index': ['postgres', 'turbopuffer'],
};

/** The manual-only dependencies' adapters in the suite's bindings: the first is live, the second ready. */
const MANUAL_ONLY_ADAPTERS: Readonly<Record<string, readonly [string, string]>> = {
  'carrier.numbers': ['twilio', 'telnyx'],
  payments: ['stripe', 'authorizenet'],
};

/**
 * failoverContract's optional features (README "Optional features"; SkipOption). An implementation
 * that can't give one lists it in `skip`, and its tests are reported as skipped.
 * - `capacity`: `setCapacityFits`, to make the capacity check before an automatic switch fail (7.3).
 */
export type FailoverFeature = 'capacity';

/** W1-FAIL's three parts, sharing their breakers (7.3). */
export interface FailoverContractSubject {
  failover: Failover;
  recorder: HealthRecorder;
  breakers: BreakerState;
}

/** What failoverContract needs beyond the interfaces, bound to the subject (7.2, 7.3, 7.5). */
export interface FailoverDriver {
  /** Writes a binding over FAILOVER_CONTRACT_ADAPTERS's adapters (7.2), as the operator does. */
  setBinding(binding: Binding): unknown;
  /** The binding as stored now, after any automatic switch (7.3). */
  binding(dependency: Dependency): Awaitable<Binding>;
  /** The subject's clock. */
  now(): Date;
  /** Moves the subject's clock forward: breaker windows and periods, and the binding cache (7.2, 7.3). */
  advance(ms: number): unknown;
  /**
   * Saves a valid credential of the organization at the vendor in the CredentialResolver the subject
   * resolves `orgId` with, and returns it (7.5). That resolver reads the subject's BreakerState.
   */
  saveOrgCredential(orgId: OrgId, vendor: Vendor): Awaitable<Credential>;
  /** Every sample recorded in vendor_health, oldest first (7.3). */
  samples(): Awaitable<readonly HealthSample[]>;
  /**
   * The CredentialBinding the adapter `fn` received was made with (7.5, Q4). The harness makes
   * FAILOVER_CONTRACT_ADAPTERS's adapters, so it can always tell.
   */
  boundTo(adapter: Adapter): CredentialBinding | undefined;
  /**
   * Feature `capacity`: makes the capacity check before an automatic switch pass or fail (7.3: the
   * calls at once fit the fallback's limit with 20% headroom).
   */
  setCapacityFits?(fits: boolean): unknown;
}

/** How failoverContract reaches W1-FAIL under test (7.3, 10.6), and the features it can't give. */
export interface FailoverContractOptions extends SkipOption<FailoverFeature> {
  /**
   * A fresh subject that codes FAILOVER_CONTRACT_ADAPTERS, with no samples or credentials, and its driver,
   * for every test.
   */
  create: CreateInstance<FailoverContractSubject, FailoverDriver>;
}

type FailoverInstance = SuiteInstance<FailoverContractSubject, FailoverDriver>;
type FailoverDependency = keyof typeof FAILOVER_CONTRACT_ADAPTERS;

const ORG_OWN = 'org_failover_contract_own';
const ORG_OTHER = 'org_failover_contract_other';

/**
 * Registers the failover contract's tests, one per rule of 7.3 and of 7.5's organization accounts, for
 * the subject `create` makes.
 */
export function failoverContract(subject: string, options: FailoverContractOptions): void {
  /** One test on a fresh instance, disposed of after it; skipped when its feature is in `options.skip`. */
  const test = (
    title: string,
    body: (instance: FailoverInstance) => Promise<void>,
    feature: FailoverFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };
  /**
   * The suite's starting bindings, read once the cache has expired: `email` with alpha live, beta
   * ready and gamma coded; `voice.outbound` with gpt-live live and ultravox ready; `llm.jobs` with
   * openai live and anthropic ready; `carrier.numbers` and `payments`, manual only, with twilio and
   * stripe live and telnyx and authorizenet ready. The `search.index` tests write their own binding.
   */
  const start = async (
    { driver }: FailoverInstance,
    email: { mode?: BindingMode; levels?: Readonly<Record<string, AdapterLevel>> } = {},
  ): Promise<void> => {
    await driver.setBinding(
      bindingOf('email', ['alpha', 'beta', 'gamma'], { mode: email.mode, levels: { gamma: 'coded', ...email.levels } }),
    );
    await driver.setBinding(bindingOf('voice.outbound', ['gpt-live', 'ultravox']));
    await driver.setBinding(bindingOf('llm.jobs', ['openai', 'anthropic']));
    await driver.setBinding(bindingOf('carrier.numbers', ['twilio', 'telnyx']));
    await driver.setBinding(bindingOf('payments', ['stripe', 'authorizenet']));
    await driver.advance(CACHE_MS);
  };
  /** Opens the platform breaker on email's alpha: ATTEMPTS vendor-side failures. */
  const openAlpha = async ({ subject }: FailoverInstance): Promise<void> => {
    for (let i = 0; i < ATTEMPTS; i += 1) expect((await attempt(subject, 'email', 'unavailable')).ranOn).toBe('alpha');
  };
  /** Opens the breaker on the organization's own OpenAI account by the breaker rule: ATTEMPTS outages. */
  const openOwnAccount = async ({ subject, driver }: FailoverInstance): Promise<Credential> => {
    const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(subject, 'voice.outbound', 'unavailable', ORG_OWN);
    return credential;
  };
  const lastSample = async ({ driver }: FailoverInstance): Promise<HealthSample | undefined> =>
    (await driver.samples()).at(-1);
  const activeOf = async ({ driver }: FailoverInstance, dependency: Dependency): Promise<string> =>
    (await driver.binding(dependency)).active;
  /** New work is refused while the breaker on `adapter`'s platform account is open (7.3; Failover). */
  const expectRefused = (outcome: { ranOn: string | null; error: unknown }, adapter: string): void => {
    expect(outcome.ranOn).toBeNull();
    expect(outcome.error).toBeInstanceOf(VendorError);
    expect(outcome.error).toMatchObject({ kind: 'unavailable', adapter });
  };

  describe(`Failover contract: ${subject}`, () => {
    // New work, results and samples ----------------------------------------------------------------

    test('runs new work once on the active adapter and returns its result unchanged (7.2, 10.6)', async (instance) => {
      await start(instance);
      const result = { receipt: 'contract-receipt' };
      const ran: string[] = [];
      const returned = await instance.subject.failover.withFailover('email', async (adapter) => {
        ran.push(adapter.id);
        return result;
      });
      expect(returned).toBe(result);
      expect(ran).toEqual(['alpha']);
    });

    test("passes the work's error through unchanged and never retries the work on another adapter (7.3)", async (instance) => {
      const { failover } = instance.subject;
      await start(instance);
      const outage = new VendorError({ kind: 'unavailable', adapter: 'alpha', message: 'contract outage' });
      const ran: string[] = [];
      const thrown = await caught(
        failover.withFailover('email', async (adapter) => {
          ran.push(adapter.id);
          throw outage;
        }),
      );
      expect(thrown).toBe(outage);
      expect(ran).toEqual(['alpha']);
      const bug = new Error('a bug in the work');
      expect(
        await caught(
          failover.withFailover('email', async () => {
            throw bug;
          }),
        ),
      ).toBe(bug);
    });

    test('records one sample per call, on the adapter and the default account (7.3)', async (instance) => {
      await start(instance);
      const before = (await instance.driver.samples()).length;
      await instance.subject.failover.withFailover('email', async () => 'sent');
      expect(await instance.driver.samples()).toHaveLength(before + 1);
      const sample = await lastSample(instance);
      expect(sample).toMatchObject({
        dependency: 'email',
        adapter: 'alpha',
        account: { kind: 'default' },
        ok: true,
        probe: false,
      });
      expect(sample?.latencyMs).toBeGreaterThanOrEqual(0);
    });

    test('records a thrown VendorError as a failure of its kind (7.3)', async (instance) => {
      await start(instance);
      await attempt(instance.subject, 'email', 'timeout');
      expect(await lastSample(instance)).toMatchObject({ adapter: 'alpha', ok: false, failure: 'timeout' });
    });

    test('counts a failure reported in the result through failureOf, and returns the result unchanged (7.3)', async (instance) => {
      await start(instance);
      const result: { ok: boolean; failure: VendorFailureKind | null } = { ok: false, failure: 'unavailable' };
      const returned = await instance.subject.failover.withFailover('email', async () => result, {
        failureOf: (r) => r.failure,
      });
      expect(returned).toBe(result);
      expect(await lastSample(instance)).toMatchObject({ adapter: 'alpha', ok: false, failure: 'unavailable' });
    });

    // The breaker rule ---------------------------------------------------------------------------------

    test('opens at 50% vendor-side failures over 10 attempts within 60 s and moves new work to the next Ready adapter (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      for (let i = 0; i < ATTEMPTS - FAILURES_TO_OPEN; i += 1) await attempt(subject, 'email', 'ok');
      for (let i = 0; i < FAILURES_TO_OPEN; i += 1) await attempt(subject, 'email', 'unavailable');
      const binding = await driver.binding('email');
      expect(binding).toMatchObject({ active: 'beta', switchedBy: 'auto' });
      expect(binding.levels.beta).toBe('live');
      expect(binding.levels.alpha).not.toBe('live');
      await driver.advance(CACHE_MS);
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('beta');
    });

    test('counts a failure reported in a result toward the breaker like a thrown one (7.3)', async (instance) => {
      await start(instance);
      for (let i = 0; i < ATTEMPTS; i += 1) {
        await instance.subject.failover.withFailover('email', async () => ({ failure: 'unavailable' as const }), {
          failureOf: (r) => r.failure,
        });
      }
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    test('stays closed below 10 attempts (7.3)', async (instance) => {
      await start(instance);
      for (let i = 0; i < ATTEMPTS - 1; i += 1) await attempt(instance.subject, 'email', 'unavailable');
      expect(await activeOf(instance, 'email')).toBe('alpha');
    });

    test('stays closed below 50% vendor-side failures (7.3)', async (instance) => {
      await start(instance);
      for (let i = 0; i <= ATTEMPTS - FAILURES_TO_OPEN; i += 1) await attempt(instance.subject, 'email', 'ok');
      for (let i = 0; i < FAILURES_TO_OPEN; i += 1) await attempt(instance.subject, 'email', 'unavailable');
      expect(await activeOf(instance, 'email')).toBe('alpha');
    });

    test('counts only the attempts of the last 60 seconds (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      for (let i = 0; i < ATTEMPTS / 2; i += 1) await attempt(subject, 'email', 'unavailable');
      await driver.advance(WINDOW_MS + SECOND_MS);
      for (let i = 0; i < ATTEMPTS / 2; i += 1) await attempt(subject, 'email', 'unavailable');
      expect(await activeOf(instance, 'email')).toBe('alpha');
      for (let i = 0; i < ATTEMPTS / 2; i += 1) await attempt(subject, 'email', 'unavailable');
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    test('counts every attempt of the last 60 seconds, not only the latest ones (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      for (let i = 0; i < ATTEMPTS / 2; i += 1) await attempt(subject, 'email', 'unavailable');
      await driver.advance(WINDOW_MS - SECOND_MS);
      for (let i = 0; i < ATTEMPTS / 2; i += 1) await attempt(subject, 'email', 'unavailable');
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    test('never opens on 429s: rate limits are capacity, not outages (7.3)', async (instance) => {
      await start(instance);
      for (let i = 0; i < 2 * ATTEMPTS; i += 1) await attempt(instance.subject, 'email', 'rate_limited');
      expect(await activeOf(instance, 'email')).toBe('alpha');
    });

    test('never opens on a refused credential or on our own mistakes (7.3; Q6)', async (instance) => {
      await start(instance);
      for (const kind of ['auth', 'invalid_request', 'not_found'] as const) {
        for (let i = 0; i < ATTEMPTS; i += 1) await attempt(instance.subject, 'email', kind);
      }
      expect(await activeOf(instance, 'email')).toBe('alpha');
    });

    test('never opens on errors of the work itself, which say nothing about the vendor (7.3; Q6)', async (instance) => {
      await start(instance);
      for (let i = 0; i < ATTEMPTS; i += 1) {
        await caught(
          instance.subject.failover.withFailover('email', async () => {
            throw new Error('a bug in the work');
          }),
        );
      }
      expect(await activeOf(instance, 'email')).toBe('alpha');
      expect((await attempt(instance.subject, 'email', 'ok')).ranOn).toBe('alpha');
    });

    test('opens on timeouts, as on 5xx (7.3)', async (instance) => {
      await start(instance);
      for (let i = 0; i < ATTEMPTS; i += 1) await attempt(instance.subject, 'email', 'timeout');
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    test("opens on the platform account's exhausted quota (7.3; Q6)", async (instance) => {
      await start(instance);
      for (let i = 0; i < ATTEMPTS; i += 1) await attempt(instance.subject, 'email', 'quota');
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    test("holds the platform account's exhausted quota to the breaker rule, so one account can't switch every customer at once (7.3; Q6)", async (instance) => {
      const { subject } = instance;
      await start(instance);
      for (let i = 0; i < ATTEMPTS - 1; i += 1) await attempt(subject, 'email', 'quota');
      expect(await activeOf(instance, 'email')).toBe('alpha');
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('alpha');
    });

    test('counts a failed probe as an attempt, beside the traffic of the same 60 seconds (7.3, 13.4)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      for (let i = 0; i < ATTEMPTS - 1; i += 1) await attempt(subject, 'email', 'unavailable');
      expect(await activeOf(instance, 'email')).toBe('alpha');
      await subject.recorder.record(probe(driver, 'email', 'alpha', { kind: 'default' }, 'unavailable'));
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    // The checks and test calls arrive at the rhythm of SYNTHETIC_PROBES (13.4): far fewer than
    // BREAKER_RULE.MIN_ATTEMPTS in one window, so the volume rule alone never catches an outage with no
    // traffic. FAILED_PROBES_IN_A_ROW failed probes in a row on the platform's own account open the
    // breaker too (Yuri, 8 December 2026, review item 63; QUESTIONS.md Q195). These tests run at the
    // real rhythm, on a clock that moves.
    test('opens on three failed probes in a row with no traffic, at the rhythm of 13.4: three API checks a minute apart (7.3, 13.4; review item 63)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      expect(PROBES_PER_WINDOW_AT_MOST).toBeLessThan(ATTEMPTS);
      expect(FAILED_PROBES).toBe(3);
      for (let i = 1; i < FAILED_PROBES; i += 1) {
        await subject.recorder.record(probe(driver, 'email', 'alpha', { kind: 'default' }, 'unavailable'));
        await driver.advance(API_CHECK_MS);
        expect(await activeOf(instance, 'email')).toBe('alpha');
      }
      await subject.recorder.record(probe(driver, 'email', 'alpha', { kind: 'default' }, 'timeout'));
      expect(await activeOf(instance, 'email')).toBe('beta');
      expect(await driver.binding('email')).toMatchObject({ active: 'beta', switchedBy: 'auto' });
    });

    test('starts the count again after a passing probe; traffic and failures that never open a breaker neither add to it nor reset it (7.3; review item 63)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const check = async (outcome: 'ok' | VendorFailureKind): Promise<void> => {
        await subject.recorder.record(probe(driver, 'email', 'alpha', { kind: 'default' }, outcome));
        await driver.advance(API_CHECK_MS);
      };
      for (let elapsed = 0; elapsed < PROBE_OUTAGE_MS; elapsed += 3 * API_CHECK_MS) {
        await check('unavailable');
        await check('unavailable');
        await check('ok');
      }
      expect(await activeOf(instance, 'email')).toBe('alpha');
      await check('unavailable');
      await check('rate_limited');
      await attempt(subject, 'email', 'ok');
      await attempt(subject, 'email', 'unavailable');
      await check('unavailable');
      expect(await activeOf(instance, 'email')).toBe('alpha');
      await check('unavailable');
      expect(await activeOf(instance, 'email')).toBe('beta');
    });

    test("never opens an organization account's breaker on failed probes in a row: that trigger is for the platform's own account (7.3; review item 63)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
      for (let i = 0; i < FAILED_PROBES + 2; i += 1) {
        await subject.recorder.record(
          probe(driver, 'voice.outbound', 'gpt-live', accountOf(credential), 'unavailable'),
        );
        await driver.advance(API_CHECK_MS);
      }
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
      expect(await activeOf(instance, 'voice.outbound')).toBe('gpt-live');
    });

    // Switching --------------------------------------------------------------------------------------

    test('never switches in manual mode (7.3)', async (instance) => {
      await start(instance, { mode: 'manual' });
      await openAlpha(instance);
      expect(await instance.driver.binding('email')).toMatchObject({ active: 'alpha', switchedBy: null });
    });

    for (const dependency of MANUAL_ONLY_DEPENDENCIES) {
      test(`never moves ${dependency} automatically, even when its binding says auto: only an operator switches it (7.1, 7.3)`, async (instance) => {
        const { subject, driver } = instance;
        const adapters = MANUAL_ONLY_ADAPTERS[dependency];
        // A dependency added to MANUAL_ONLY_DEPENDENCIES needs its adapters here and in FAILOVER_CONTRACT_ADAPTERS.
        expect(adapters).toBeDefined();
        if (adapters === undefined) return;
        const [live] = adapters;
        await start(instance);
        // The store may refuse an automatic binding for it (BindingSchema); if it takes one, nothing switches either.
        await caught((async () => driver.setBinding(bindingOf(dependency, adapters, { mode: 'auto' })))());
        await driver.advance(CACHE_MS);
        for (let i = 0; i < ATTEMPTS; i += 1) {
          expect((await attempt(subject, dependency as FailoverDependency, 'unavailable')).ranOn).toBe(live);
        }
        expect(await driver.binding(dependency)).toMatchObject({ active: live, switchedBy: null });
        await driver.advance(CACHE_MS);
        expectRefused(await attempt(subject, dependency as FailoverDependency, 'ok'), live);
      });
    }

    test('never moves search.index from Postgres to an external index automatically: that takes a backfill and an operator (7.1, 7.3; Q197)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      await driver.setBinding(bindingOf('search.index', ['postgres', 'turbopuffer'], { mode: 'auto' }));
      await driver.advance(CACHE_MS);
      for (let i = 0; i < ATTEMPTS; i += 1) {
        expect((await attempt(subject, 'search.index', 'unavailable')).ranOn).toBe('postgres');
      }
      expect(await driver.binding('search.index')).toMatchObject({ active: 'postgres', switchedBy: null });
      await driver.advance(CACHE_MS);
      expectRefused(await attempt(subject, 'search.index', 'ok'), 'postgres');
    });

    // 7.1's order puts Postgres first, so "later in the order" alone would never reach it (Q246).
    for (const order of [
      ['postgres', 'turbopuffer'],
      ['turbopuffer', 'postgres'],
    ] as const) {
      test(`moves search.index back to Postgres automatically when the external index fails, Postgres ${order[0] === 'postgres' ? 'first' : 'last'} in the order (7.1, 7.3; Q197, Q246)`, async (instance) => {
        const { subject, driver } = instance;
        await start(instance);
        await driver.setBinding(bindingOf('search.index', order, { mode: 'auto', active: 'turbopuffer' }));
        await driver.advance(CACHE_MS);
        for (let i = 0; i < ATTEMPTS; i += 1) await attempt(subject, 'search.index', 'unavailable');
        expect(await driver.binding('search.index')).toMatchObject({ active: 'postgres', switchedBy: 'auto' });
        await driver.advance(CACHE_MS);
        expect((await attempt(subject, 'search.index', 'ok')).ranOn).toBe('postgres');
      });
    }

    test("never switches to an adapter that is only Coded, and refuses the new work it can't move (7.3, 7.4)", async (instance) => {
      await start(instance, { levels: { beta: 'coded', gamma: 'coded' } });
      await openAlpha(instance);
      expect(await activeOf(instance, 'email')).toBe('alpha');
      await instance.driver.advance(CACHE_MS);
      expectRefused(await attempt(instance.subject, 'email', 'ok'), 'alpha');
    });

    test(
      "never switches without the capacity to take the work, and refuses the new work it can't move (7.3)",
      async (instance) => {
        const setCapacityFits = driverMethod(instance.driver, 'setCapacityFits');
        await start(instance);
        await setCapacityFits(false);
        await openAlpha(instance);
        expect(await activeOf(instance, 'email')).toBe('alpha');
        await instance.driver.advance(CACHE_MS);
        expectRefused(await attempt(instance.subject, 'email', 'ok'), 'alpha');
      },
      'capacity',
    );

    test('switches back only by hand: new work stays on the fallback after the primary recovers (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      await openAlpha(instance);
      expect(await activeOf(instance, 'email')).toBe('beta');
      await driver.advance(OPEN_MS + SECOND_MS);
      for (let i = 0; i < 3; i += 1)
        await subject.recorder.record(probe(driver, 'email', 'alpha', { kind: 'default' }, 'ok'));
      await driver.advance(CACHE_MS);
      expect(await activeOf(instance, 'email')).toBe('beta');
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('beta');
    });

    // An open breaker and its probe ----------------------------------------------------------------------

    test("refuses new work it can't move while the breaker is open, without calling the adapter or recording a sample, saying how long it stays open (7.3)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance, { mode: 'manual' });
      await openAlpha(instance);
      const recorded = (await driver.samples()).length;
      let elapsed = 0;
      for (const wait of [0, OPEN_MS / 2, OPEN_MS / 2 - SECOND_MS]) {
        await driver.advance(wait);
        elapsed += wait;
        const refused = await attempt(subject, 'email', 'ok');
        expectRefused(refused, 'alpha');
        const retryAfterMs = refused.error instanceof VendorError ? refused.error.retryAfterMs : undefined;
        expect(typeof retryAfterMs).toBe('number');
        expect(retryAfterMs ?? 0).toBeGreaterThan(0);
        expect(retryAfterMs ?? OPEN_MS + 1).toBeLessThanOrEqual(OPEN_MS - elapsed);
      }
      expect(await driver.samples()).toHaveLength(recorded);
    });

    test('stays open for the whole 5 minutes, whatever is recorded on it meanwhile (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance, { mode: 'manual' });
      await openAlpha(instance);
      await driver.advance(OPEN_MS / 2);
      for (let i = 0; i < ATTEMPTS; i += 1) {
        await subject.recorder.record(probe(driver, 'email', 'alpha', { kind: 'default' }, 'ok'));
      }
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBeNull();
    });

    test('lets a call through after 5 minutes, and its success closes the breaker (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance, { mode: 'manual' });
      await openAlpha(instance);
      await driver.advance(OPEN_MS + SECOND_MS);
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('alpha');
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('alpha');
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('alpha');
    });

    test('lets only one call through while the probe is in flight (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance, { mode: 'manual' });
      await openAlpha(instance);
      await driver.advance(OPEN_MS + SECOND_MS);
      const ran: string[] = [];
      let finish: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const inFlight = subject.failover.withFailover('email', async (adapter) => {
        ran.push(adapter.id);
        await held;
        return 'probed';
      });
      await until(() => ran.length > 0);
      expect(ran).toEqual(['alpha']);
      expectRefused(await attempt(subject, 'email', 'ok'), 'alpha');
      finish();
      expect(await inFlight).toBe('probed');
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('alpha');
    });

    test('a failed probe opens the breaker for another 5 minutes (7.3)', async (instance) => {
      const { subject, driver } = instance;
      await start(instance, { mode: 'manual' });
      await openAlpha(instance);
      await driver.advance(OPEN_MS + SECOND_MS);
      expect((await attempt(subject, 'email', 'unavailable')).ranOn).toBe('alpha');
      await driver.advance(OPEN_MS - SECOND_MS);
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBeNull();
      await driver.advance(2 * SECOND_MS);
      expect((await attempt(subject, 'email', 'ok')).ranOn).toBe('alpha');
    });

    // Organization accounts (7.3 "Breakers per account", 7.5) ------------------------------------------

    test("runs an organization's new work on its own valid credential, bound to exactly it, and records it on that account (7.3, 7.5)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
      let bound = 'not read';
      const ranOn = await subject.failover.withFailover(
        'voice.outbound',
        async (adapter) => {
          bound = describeBinding(driver.boundTo(adapter));
          return adapter.id;
        },
        { orgId: ORG_OWN },
      );
      expect(ranOn).toBe('gpt-live');
      expect(bound).toBe(describeBinding({ credential }));
      expect(await lastSample(instance)).toMatchObject({
        dependency: 'voice.outbound',
        adapter: 'gpt-live',
        account: { kind: 'org', orgId: ORG_OWN, credentialId: credential.id },
        ok: true,
      });
    });

    test("runs an organization's LLM job on its own OpenAI key, bound to exactly it, and records it on that account (7.5; Q17)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
      let bound = 'not read';
      const ranOn = await subject.failover.withFailover(
        'llm.jobs',
        async (adapter) => {
          bound = describeBinding(driver.boundTo(adapter));
          return adapter.id;
        },
        { orgId: ORG_OWN },
      );
      expect(ranOn).toBe('openai');
      expect(bound).toBe(describeBinding({ credential }));
      expect(await lastSample(instance)).toMatchObject({
        dependency: 'llm.jobs',
        adapter: 'openai',
        account: accountOf(credential),
        ok: true,
      });
    });

    test('runs an organization without its own credential on the default account (7.5)', async (instance) => {
      await start(instance);
      expect((await attempt(instance.subject, 'voice.outbound', 'ok', ORG_OTHER)).ranOn).toBe('gpt-live');
      expect((await lastSample(instance))?.account).toEqual({ kind: 'default' });
    });

    test("runs work on the default account when the adapter's vendor holds no organization credentials (7.5; Q17)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      await driver.saveOrgCredential(ORG_OWN, 'openai');
      expect((await attempt(subject, 'email', 'ok', ORG_OWN)).ranOn).toBe('alpha');
      expect((await lastSample(instance))?.account).toEqual({ kind: 'default' });
      await driver.setBinding(bindingOf('llm.jobs', ['openai', 'anthropic'], { active: 'anthropic' }));
      await driver.advance(CACHE_MS);
      expect((await attempt(subject, 'llm.jobs', 'ok', ORG_OWN)).ranOn).toBe('anthropic');
      expect((await lastSample(instance))?.account).toEqual({ kind: 'default' });
    });

    test("opens only the organization account's breaker, and never moves the platform binding (7.3)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await openOwnAccount(instance);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
      await driver.advance(CACHE_MS);
      expect(await activeOf(instance, 'voice.outbound')).toBe('gpt-live');
      expect((await attempt(subject, 'voice.outbound', 'ok', ORG_OTHER)).ranOn).toBe('gpt-live');
      expect((await lastSample(instance))?.account).toEqual({ kind: 'default' });
    });

    test("opens an organization account's breaker on outages by the breaker rule: not before 10 attempts (7.3)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
      for (let i = 0; i < ATTEMPTS - 1; i += 1) await attempt(subject, 'voice.outbound', 'unavailable', ORG_OWN);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
      expect((await lastSample(instance))?.account).toEqual(accountOf(credential));
      await attempt(subject, 'voice.outbound', 'unavailable', ORG_OWN);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
    });

    test("opens an organization account's breaker at its first exhausted quota, without the minimum volume, and moves its new work to the default (7.3; Q6)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
      expect((await attempt(subject, 'voice.outbound', 'quota', ORG_OWN)).ranOn).toBe('gpt-live');
      expect(await lastSample(instance)).toMatchObject({ account: accountOf(credential), ok: false, failure: 'quota' });
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
      expect((await attempt(subject, 'voice.outbound', 'ok', ORG_OWN)).ranOn).toBe('gpt-live');
      expect((await lastSample(instance))?.account).toEqual({ kind: 'default' });
      await driver.advance(CACHE_MS);
      expect(await activeOf(instance, 'voice.outbound')).toBe('gpt-live');
    });

    test("moves an organization's new work to the default while its account's breaker is open (7.3, 7.5)", async (instance) => {
      await start(instance);
      await openOwnAccount(instance);
      expect((await attempt(instance.subject, 'voice.outbound', 'ok', ORG_OWN)).ranOn).toBe('gpt-live');
      expect((await lastSample(instance))?.account).toEqual({ kind: 'default' });
    });

    test("keeps an organization account's breaker open for 5 minutes, whatever is recorded on it meanwhile (7.3)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await openOwnAccount(instance);
      await driver.advance(OPEN_MS / 2);
      await subject.recorder.record(probe(driver, 'voice.outbound', 'gpt-live', accountOf(credential), 'ok'));
      await driver.advance(OPEN_MS / 2 - SECOND_MS);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
    });

    test("closes an organization account's breaker when a probe passes after 5 minutes (7.3)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await openOwnAccount(instance);
      await driver.advance(OPEN_MS + SECOND_MS);
      await subject.recorder.record(probe(driver, 'voice.outbound', 'gpt-live', accountOf(credential), 'ok'));
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
      await attempt(subject, 'voice.outbound', 'ok', ORG_OWN);
      expect((await lastSample(instance))?.account).toEqual(accountOf(credential));
    });

    test("a failed probe keeps an organization account's breaker open another 5 minutes (7.3)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await openOwnAccount(instance);
      await driver.advance(OPEN_MS + SECOND_MS);
      await subject.recorder.record(probe(driver, 'voice.outbound', 'gpt-live', accountOf(credential), 'unavailable'));
      await driver.advance(OPEN_MS - SECOND_MS);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
      await driver.advance(2 * SECOND_MS);
      await subject.recorder.record(probe(driver, 'voice.outbound', 'gpt-live', accountOf(credential), 'ok'));
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
    });

    test("never opens an organization account's breaker on 429s or a refused credential (7.3; Q6)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'openai');
      for (let i = 0; i < 2 * ATTEMPTS; i += 1) await attempt(subject, 'voice.outbound', 'rate_limited', ORG_OWN);
      for (let i = 0; i < ATTEMPTS; i += 1) await attempt(subject, 'voice.outbound', 'auth', ORG_OWN);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
      await attempt(subject, 'voice.outbound', 'ok', ORG_OWN);
      expect((await lastSample(instance))?.account).toEqual(accountOf(credential));
    });

    test("lets an organization's own carrier account that can't be used stop the work, with no fallback to the operator's account: fn never runs and nothing is recorded (7.5; review item 64; Q202)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await driver.saveOrgCredential(ORG_OWN, 'twilio');
      for (let i = 0; i < ATTEMPTS; i += 1) await attempt(subject, 'carrier.numbers', 'unavailable', ORG_OWN);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
      const recorded = (await driver.samples()).length;
      let ran = false;
      const error = await caught(
        subject.failover.withFailover(
          'carrier.numbers',
          async () => {
            ran = true;
          },
          { orgId: ORG_OWN },
        ),
      );
      expect(error).toBeInstanceOf(OwnCarrierUnavailableError);
      expect(error).toMatchObject({ orgId: ORG_OWN, credentialId: credential.id, reason: 'account_open' });
      expect(ran).toBe(false);
      expect((await driver.samples()).length).toBe(recorded);
    });

    test('answers closed for an account that never failed (7.3)', async (instance) => {
      await start(instance);
      const credential = await instance.driver.saveOrgCredential(ORG_OWN, 'openai');
      expect(await instance.subject.breakers.orgAccountOpen(credential.id)).toBe(false);
      expect(await instance.subject.breakers.orgAccountOpen('cred_failover_contract_unknown')).toBe(false);
      expect(await instance.subject.breakers.orgAccountClosed(credential.id)).toBe(true);
      expect(await instance.subject.breakers.orgAccountClosed('cred_failover_contract_unknown')).toBe(true);
    });

    // A reader that records no outcome on the account, such as the keeper that points an organization's
    // trunks (7.5 "Trunks"), reads the breaker with orgAccountClosed, so it never takes the probe place
    // that work reporting an outcome needs (QUESTIONS.md Q272).
    test("reads an organization account's breaker without taking its probe place: closed only once a sample closed it, so a half-open breaker counts as open (7.3; Q272)", async (instance) => {
      const { subject, driver } = instance;
      await start(instance);
      const credential = await openOwnAccount(instance);
      expect(await subject.breakers.orgAccountClosed(credential.id)).toBe(false);
      await driver.advance(OPEN_MS + SECOND_MS);
      expect(await subject.breakers.orgAccountClosed(credential.id)).toBe(false);
      expect(await subject.breakers.orgAccountClosed(credential.id)).toBe(false);
      // The probe places are all still free: the callers that may probe take them, and the next is refused.
      for (let i = 0; i < BREAKER_RULE.PROBES_AFTER_OPEN; i += 1) {
        expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
      }
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(true);
      expect(await subject.breakers.orgAccountClosed(credential.id)).toBe(false);
      await subject.recorder.record(probe(driver, 'voice.outbound', 'gpt-live', accountOf(credential), 'ok'));
      expect(await subject.breakers.orgAccountClosed(credential.id)).toBe(true);
      expect(await subject.breakers.orgAccountOpen(credential.id)).toBe(false);
    });
  });
}

// Helpers --------------------------------------------------------------------------------------------

/**
 * A binding for the suites (7.2): `active` (default: the first in `order`) is live, the others ready
 * unless `levels` says otherwise; mode `auto` unless `mode` says otherwise, or `manual` for a
 * dependency only an operator switches (MANUAL_ONLY_DEPENDENCIES); never switched. Not checked, so a
 * test can offer the store a binding BindingSchema refuses.
 */
function bindingOf(
  dependency: Dependency,
  order: readonly string[],
  options: { active?: string; mode?: BindingMode; levels?: Readonly<Record<string, AdapterLevel>> } = {},
): Binding {
  const active = options.active ?? order[0] ?? '';
  const levels: Record<string, AdapterLevel> = {};
  for (const id of order) levels[id] = id === active ? 'live' : (options.levels?.[id] ?? 'ready');
  return {
    dependency,
    order: [...order],
    levels,
    mode: options.mode ?? (MANUAL_ONLY_DEPENDENCIES.includes(dependency) ? 'manual' : 'auto'),
    active,
    switchedAt: null,
    switchedBy: null,
    reason: null,
  };
}

function levelsOf(listed: ReadonlyArray<{ id: string; level: AdapterLevel }>): Array<[string, AdapterLevel]> {
  return listed.map((entry) => [entry.id, entry.level]);
}

/** A CredentialBinding as plain text, compared by credential ID and version (Secrets compare alike). */
function describeBinding(bind: CredentialBinding | undefined): string {
  if (bind === undefined) return 'default';
  if ('orgId' in bind) return `org:${bind.orgId}`;
  return `credential:${bind.credential.id}@${bind.credential.version}`;
}

function contractCredential(): Credential {
  return {
    id: 'cred_lookup_contract',
    source: 'org',
    orgId: LOOKUP_ORG,
    routeToken: 'rt_lookup_contract',
    version: 3,
    vendor: 'openai',
    projectId: 'proj_lookup_contract',
    apiKey: new Secret('lookup-contract-key'),
    webhookSecret: new Secret('lookup-contract-webhook-secret'),
  };
}

function accountOf(credential: Credential): HealthAccount {
  return { kind: 'org', orgId: credential.orgId ?? '', credentialId: credential.id };
}

/**
 * One piece of new work whose vendor call ends as `outcome`. Resolves to the adapter `fn` ran on
 * (null when it never ran) and what withFailover threw (null when it resolved).
 */
async function attempt(
  subject: FailoverContractSubject,
  dependency: FailoverDependency,
  outcome: 'ok' | VendorFailureKind,
  orgId?: OrgId,
): Promise<{ ranOn: string | null; error: unknown }> {
  const ran: string[] = [];
  try {
    await subject.failover.withFailover(
      dependency,
      async (adapter) => {
        ran.push(adapter.id);
        if (outcome !== 'ok')
          throw new VendorError({ kind: outcome, adapter: adapter.id, message: `contract ${outcome}` });
        return 'done';
      },
      orgId === undefined ? {} : { orgId },
    );
    return { ranOn: ran[0] ?? null, error: null };
  } catch (error) {
    return { ranOn: ran[0] ?? null, error };
  }
}

/** A synthetic probe's outcome (13.4), as W1-OPS records it now. */
function probe(
  driver: FailoverDriver,
  dependency: Dependency,
  adapter: string,
  account: HealthAccount,
  outcome: 'ok' | VendorFailureKind,
): HealthSample {
  const base = { dependency, adapter, account, latencyMs: 0, probe: true, at: driver.now() };
  return outcome === 'ok' ? { ...base, ok: true } : { ...base, ok: false, failure: outcome };
}

/** What the promise rejected with; a marker when it resolved. */
async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return error;
  }
}

/** Waits for a condition across event-loop turns, as work in flight reaches the vendor call; stops after 200. */
async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
