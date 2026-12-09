// FakeCredentialResolver against credentialResolverContract (7.5, 10.1), alone and reading a
// FakeHealthRecorder's breakers, then its own test controls.

import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import type { CredentialId, OrgId } from '../src/common.ts';
import { BREAKER_RULE } from '../src/constants.ts';
import { FakeHealthRecorder } from '../src/fakes/adapter-lookup.ts';
import { FakeCredentialResolver } from '../src/fakes/credentials.ts';
import {
  type CredentialResolverDriver,
  credentialResolverContract,
  type OrgCredentialSeed,
} from '../src/suites/credentials.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import { CREDENTIAL_VENDORS, type Credential, type CredentialResolver } from '../src/vendors/credentials.ts';
import type { BreakerState, HealthAccount } from '../src/vendors/dependency.ts';

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** Instances the suite created and hasn't disposed of: it disposes of each one after its test. */
const undisposed = new Set<object>();

/** A suite instance whose disposal is seen. */
function tracked(
  subject: CredentialResolver,
  driver: CredentialResolverDriver,
): SuiteInstance<CredentialResolver, CredentialResolverDriver> {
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

// The fake passes its suite --------------------------------------------------------------------------------

credentialResolverContract('FakeCredentialResolver', {
  create: () => {
    const resolver = new FakeCredentialResolver();
    return tracked(resolver, resolver);
  },
});

credentialResolverContract("FakeCredentialResolver, reading a FakeHealthRecorder's breakers", {
  create: () => {
    const clock = new ManualClock();
    const recorder = new FakeHealthRecorder({ now: clock.now });
    const resolver = new FakeCredentialResolver({ breakers: recorder, now: clock.now });
    /** Breakers the driver opened on the recorder, closed again by letting their period pass (7.3). */
    const tripped = new Set<CredentialId>();
    const driver: CredentialResolverDriver = {
      save: (seed) => resolver.save(seed),
      setStatus: (id, status) => resolver.setStatus(id, status),
      status: (id) => resolver.status(id),
      setBreakerOpen: async (credentialId, open) => {
        const saved = await resolver.byId(credentialId);
        if (saved === null || saved.orgId === null) throw new Error(`no organization credential ${credentialId}`);
        const account: HealthAccount = { kind: 'org', orgId: saved.orgId, credentialId };
        if (open) {
          recorder.trip({ dependency: 'voice.outbound', adapter: 'gpt-live', account });
          tripped.add(credentialId);
          return;
        }
        if (!tripped.delete(credentialId)) return;
        clock.advance(BREAKER_RULE.OPEN_MS);
        await recorder.record({
          dependency: 'voice.outbound',
          adapter: 'gpt-live',
          account,
          ok: true,
          latencyMs: 1,
          probe: true,
          at: clock.now(),
        });
      },
      setBreakerHalfOpen: async (credentialId) => {
        const saved = await resolver.byId(credentialId);
        if (saved === null || saved.orgId === null) throw new Error(`no organization credential ${credentialId}`);
        const account: HealthAccount = { kind: 'org', orgId: saved.orgId, credentialId };
        if (!tripped.has(credentialId)) {
          recorder.trip({ dependency: 'voice.outbound', adapter: 'gpt-live', account });
          tripped.add(credentialId);
        }
        // Once OPEN_MS has passed, the recorder lets PROBES_AFTER_OPEN callers through (7.3).
        clock.advance(BREAKER_RULE.OPEN_MS);
      },
      remove: (id) => resolver.remove(id),
      alerts: () => resolver.alerts(),
    };
    return tracked(resolver, driver);
  },
});

// The fake's test controls --------------------------------------------------------------------------------

function openAi(orgId: OrgId, n: number): Extract<OrgCredentialSeed, { vendor: 'openai' }> {
  return {
    orgId,
    vendor: 'openai',
    projectId: `proj_${orgId}_${n}`,
    apiKey: `fake-openai-key-${orgId}-${n}`,
    webhookSecret: `fake-openai-webhook-secret-${orgId}-${n}`,
  };
}

function apiKeyOf(credential: Credential | null): string | null {
  return credential === null || credential.vendor === 'twilio' ? null : credential.apiKey.reveal();
}

describe('FakeCredentialResolver test controls', () => {
  it("holds the operator's fake default for every vendor, at version 1 (7.5)", async () => {
    const resolver = new FakeCredentialResolver();
    for (const vendor of CREDENTIAL_VENDORS) {
      const fallback = resolver.defaultCredential(vendor);
      expect(fallback).toMatchObject({
        id: `env:${vendor}`,
        source: 'default',
        orgId: null,
        routeToken: `rt_env_${vendor}`,
        version: 1,
        vendor,
      });
      expect(await resolver.credentialFor('org_none', vendor)).toMatchObject({ id: fallback.id, version: 1 });
      expect(await resolver.byId(fallback.id, 2)).toBeNull();
    }
  });

  it('numbers credentials and route tokens from counters, and versions from 1 (7.5, 10.1)', () => {
    const resolver = new FakeCredentialResolver();
    expect(resolver.save(openAi('org_a', 1))).toMatchObject({ id: 'cred_1', routeToken: 'rt_1', version: 1 });
    expect(
      resolver.save({ orgId: 'org_b', vendor: 'telnyx', apiKey: 'fake-telnyx-key', webhookSecret: null }),
    ).toMatchObject({
      id: 'cred_2',
      routeToken: 'rt_2',
      version: 1,
      webhookSecret: null,
    });
    expect(resolver.save(openAi('org_a', 2))).toMatchObject({ id: 'cred_1', routeToken: 'rt_1', version: 2 });
  });

  it('saves with the status given, and refuses to set the status of an unknown credential (7.5 Validation)', async () => {
    const resolver = new FakeCredentialResolver();
    const saved = resolver.save(openAi('org_a', 1), { status: 'unverified' });
    expect(resolver.status(saved.id)).toBe('unverified');
    expect((await resolver.credentialFor('org_a', 'openai')).source).toBe('default');
    expect(resolver.status('cred_unknown')).toBeNull();
    expect(() => resolver.setStatus('cred_unknown', 'valid')).toThrow();
  });

  it('asks the breakers only about a valid credential (7.3, 7.5)', async () => {
    const asked: string[] = [];
    const breakers: BreakerState = {
      orgAccountOpen: async (credentialId) => {
        asked.push(`open ${credentialId}`);
        return false;
      },
      orgAccountClosed: async (credentialId) => {
        asked.push(`closed ${credentialId}`);
        return true;
      },
    };
    const resolver = new FakeCredentialResolver({ breakers });
    await resolver.credentialFor('org_a', 'openai');
    const saved = resolver.save(openAi('org_a', 1), { status: 'invalid' });
    await resolver.credentialFor('org_a', 'openai');
    await resolver.credentialFor('org_a', 'openai', { probe: false });
    expect(asked).toEqual([]);
    resolver.setStatus(saved.id, 'valid');
    expect((await resolver.credentialFor('org_a', 'openai')).id).toBe(saved.id);
    expect(asked).toEqual([`open ${saved.id}`]);
    // A caller that records no outcome reads the breaker without taking a probe place (Q272).
    expect((await resolver.credentialFor('org_a', 'openai', { probe: false })).id).toBe(saved.id);
    expect(asked).toEqual([`open ${saved.id}`, `closed ${saved.id}`]);
  });

  it('forces a breaker open on top of the breakers option, and stops forcing it (7.3)', async () => {
    const recorder = new FakeHealthRecorder();
    const resolver = new FakeCredentialResolver({ breakers: recorder });
    const saved = resolver.save(openAi('org_a', 1));
    resolver.setBreakerOpen(saved.id, true);
    expect((await resolver.credentialFor('org_a', 'openai')).source).toBe('default');
    resolver.setBreakerOpen(saved.id, false);
    expect((await resolver.credentialFor('org_a', 'openai')).id).toBe(saved.id);
    recorder.trip({
      dependency: 'voice.outbound',
      adapter: 'gpt-live',
      account: { kind: 'org', orgId: 'org_a', credentialId: saved.id },
    });
    resolver.setBreakerOpen(saved.id, false);
    expect((await resolver.credentialFor('org_a', 'openai')).source).toBe('default');
  });

  it('raises one alert when a credential turns invalid, at the clock time, and ignores defaults and unknown IDs (7.5 On failure)', async () => {
    const clock = new ManualClock();
    const resolver = new FakeCredentialResolver({ now: clock.now });
    const saved = resolver.save(openAi('org_a', 1));
    await resolver.reportFailure(saved.id, 'auth', 'the vendor answered 401');
    await resolver.reportFailure(saved.id, 'auth', 'the vendor answered 401 again');
    await resolver.reportFailure('env:openai', 'auth', 'the default failed');
    await resolver.reportFailure('cred_unknown', 'quota', 'no such credential');
    expect(resolver.alerts()).toEqual([
      {
        credentialId: saved.id,
        orgId: 'org_a',
        vendor: 'openai',
        kind: 'auth',
        reason: 'the vendor answered 401',
        at: clock.now(),
      },
    ]);
    resolver.setStatus(saved.id, 'valid');
    clock.advance(1_000);
    await resolver.reportFailure(saved.id, 'auth', 'refused once more');
    expect(resolver.alerts().map((alert) => [alert.reason, alert.at])).toEqual([
      ['the vendor answered 401', new Date(clock.now().getTime() - 1_000)],
      ['refused once more', clock.now()],
    ]);
  });

  it('raises an alert for every quota report and leaves the status as it was (7.5 On failure; Q6)', async () => {
    const clock = new ManualClock();
    const resolver = new FakeCredentialResolver({ now: clock.now });
    const saved = resolver.save(openAi('org_a', 1));
    await resolver.reportFailure(saved.id, 'quota', 'insufficient_quota');
    clock.advance(BREAKER_RULE.OPEN_MS);
    await resolver.reportFailure(saved.id, 'quota', 'insufficient_quota again');
    expect(resolver.status(saved.id)).toBe('valid');
    expect(resolver.alerts().map((alert) => [alert.kind, alert.reason, alert.at])).toEqual([
      ['quota', 'insufficient_quota', new Date(clock.now().getTime() - BREAKER_RULE.OPEN_MS)],
      ['quota', 'insufficient_quota again', clock.now()],
    ]);
    resolver.setStatus(saved.id, 'unverified');
    await resolver.reportFailure(saved.id, 'quota', 'insufficient_quota while unverified');
    expect(resolver.status(saved.id)).toBe('unverified');
    expect(resolver.alerts()).toHaveLength(3);
  });

  it('keeps an OpenAI credential without its webhook secret unverified, and refuses to make it valid (7.5 Webhooks; Q5)', async () => {
    const resolver = new FakeCredentialResolver();
    const pending = resolver.save({ ...openAi('org_a', 1), webhookSecret: null });
    expect(pending).toMatchObject({ id: 'cred_1', routeToken: 'rt_1', version: 1, webhookSecret: null });
    expect(resolver.status(pending.id)).toBe('unverified');
    expect(() => resolver.setStatus(pending.id, 'valid')).toThrow();
    expect(() => resolver.save({ ...openAi('org_a', 2), webhookSecret: null }, { status: 'valid' })).toThrow();
    expect(resolver.status(pending.id)).toBe('unverified');
    resolver.setStatus(pending.id, 'invalid');
    expect(resolver.status(pending.id)).toBe('invalid');
    expect(resolver.save(openAi('org_a', 3))).toMatchObject({ id: pending.id, routeToken: 'rt_1', version: 2 });
    expect(resolver.status(pending.id)).toBe('valid');
    expect((await resolver.credentialFor('org_a', 'openai')).id).toBe(pending.id);
    const telnyx = resolver.save({ orgId: 'org_a', vendor: 'telnyx', apiKey: 'fake-telnyx-key', webhookSecret: null });
    expect(resolver.status(telnyx.id)).toBe('valid');
  });

  it('removes a credential with every version, and a new save starts a new credential (10.4)', async () => {
    const resolver = new FakeCredentialResolver();
    const first = resolver.save(openAi('org_a', 1));
    resolver.save(openAi('org_a', 2));
    resolver.remove(first.id);
    expect(await resolver.byId(first.id, 1)).toBeNull();
    expect(await resolver.byRouteToken('openai', first.routeToken)).toBeNull();
    expect(resolver.status(first.id)).toBeNull();
    expect(resolver.save(openAi('org_a', 3))).toMatchObject({ id: 'cred_2', version: 1 });
  });

  it('returns copies, so a caller changing one changes nothing held (7.5)', async () => {
    const resolver = new FakeCredentialResolver();
    const saved = resolver.save(openAi('org_a', 1));
    const read = await resolver.credentialFor('org_a', 'openai');
    read.routeToken = 'changed';
    read.version = 99;
    const fallback = resolver.defaultCredential('openai');
    fallback.routeToken = 'changed';
    expect(await resolver.credentialFor('org_a', 'openai')).toMatchObject({ routeToken: saved.routeToken, version: 1 });
    expect(resolver.defaultCredential('openai').routeToken).toBe('rt_env_openai');
    expect(apiKeyOf(await resolver.byId(saved.id, 1))).toBe('fake-openai-key-org_a-1');
  });
});
