// The operator's trunk (src/platform-trunk.ts; QUESTIONS.md Q12) over the contracts' fakes and a test
// database: made once with its row, left alone while it points where it should, moved when the
// voice.inbound binding or the operator's project changes, never touching the safety net's URL, the
// termination, or an organization's trunk, and never a second trunk under another name. The job does
// nothing until the environment names the trunk; the switch effect sends it once the lookups have
// read the switch.

import type { Services } from '@devresponse/voice-api-kit';
import {
  type AdapterLevel,
  BINDING_LOOKUP,
  type Binding,
  type Credential,
  type CredentialResolver,
  type Dependency,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeCarrier,
  FakeCredentialResolver,
  FakeVoiceEngine,
} from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { type AllTables, FakeNotifications, inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { Transaction } from 'kysely';
import { PLATFORM_TRUNK_AFTER_SWITCH_MS, platformTrunkJob, platformTrunkSwitchEffect } from '../src/jobs.ts';
import { keepPlatformTrunks, platformTrunkName } from '../src/platform-trunk.ts';

const database = useTestDatabase();

/** This test environment's trunk name (`VOICE_PLATFORM_TRUNK_NAME`). */
const NAME = 'voice-test';

function binding(dependency: Dependency, levels: Record<string, AdapterLevel>, active: string): Binding {
  return {
    dependency,
    order: Object.keys(levels),
    levels,
    // carrier.numbers is switched only by an operator (MANUAL_ONLY_DEPENDENCIES).
    mode: dependency === 'carrier.numbers' ? 'manual' : 'auto',
    active,
    switchedAt: null,
    switchedBy: null,
    reason: null,
  };
}

interface Setup {
  services: Services;
  lookup: FakeAdapterLookup;
  carrier: FakeCarrier;
  gptLive: FakeVoiceEngine;
  ultravox: FakeVoiceEngine;
  credentials: FakeCredentialResolver;
  /** The error lines the pass logged. */
  errors: string[];
  /** Credentials `byId` answers null for, as when the operator's key isn't configured. */
  missing: Set<string>;
  /** The operator's OpenAI credential as `byId` answers it, for a change of project. */
  openai: { current: Credential };
}

/** The lookup's clock: a binding written by a test is read once its 5-second cache runs out (7.2). */
let clockMs = Date.parse('2026-12-09T15:00:00Z');
const now = (): Date => new Date(clockMs);
const later = (): void => {
  clockMs += 6_000;
};

function setUp(): Setup {
  const credentials = new FakeCredentialResolver({ now });
  const gptLive = new FakeVoiceEngine({ engine: 'gpt-live', credentials, now });
  const ultravox = new FakeVoiceEngine({ engine: 'ultravox', credentials, now });
  const carrier = new FakeCarrier({ carrier: 'twilio', credentials, now });
  const lookup = new FakeAdapterLookup({
    bindings: [
      binding('voice.inbound', { 'gpt-live': 'live', ultravox: 'coded' }, 'gpt-live'),
      binding('carrier', { twilio: 'live' }, 'twilio'),
      binding('carrier.numbers', { twilio: 'live' }, 'twilio'),
    ],
    adapters: {
      'voice.inbound': { 'gpt-live': (bind) => gptLive.bound(bind), ultravox: (bind) => ultravox.bound(bind) },
      carrier: { twilio: (bind) => carrier.bound(bind) },
      'carrier.numbers': { twilio: (bind) => carrier.bound(bind) },
    },
    now,
  });
  const missing = new Set<string>();
  const openai = { current: credentials.defaultCredential('openai') as Credential };
  const resolver: CredentialResolver = {
    credentialFor: (orgId, vendor) => credentials.credentialFor(orgId, vendor),
    byRouteToken: (vendor, token) => credentials.byRouteToken(vendor, token),
    byId: async (id, version) => {
      if (missing.has(id)) return null;
      if (id === 'env:openai') return openai.current;
      return credentials.byId(id, version);
    },
    reportFailure: (id, kind, reason, version) => credentials.reportFailure(id, kind, reason, version),
  };
  const errors: string[] = [];
  const logger = createLogger({
    write: (line) => {
      const parsed = JSON.parse(line) as { level: string; msg: string };
      if (parsed.level === 'error') errors.push(parsed.msg);
    },
  });
  const services: Services = {
    db: database.db,
    adapters: lookup,
    notifications: new FakeNotifications(),
    jobs: {
      send: async () => null,
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now,
    logger,
    domains: { credentials: resolver },
  };
  return { services, lookup, carrier, gptLive, ultravox, credentials, errors, missing, openai };
}

/** Runs `work` in a platform transaction as the core module, which owns core.trunks. */
function core<T>(work: (trx: Transaction<AllTables>) => Promise<T>): Promise<T> {
  return withPlatform(database.db, (tx) => inModule(tx, 'core', work));
}

async function platformRows() {
  return core((trx) => trx.selectFrom('core.trunks').selectAll().where('org_id', 'is', null).orderBy('id').execute());
}

function ensures(carrier: FakeCarrier): number {
  return carrier.requests().filter((request) => request.method === 'ensureTrunk').length;
}

function sipOf(engine: FakeVoiceEngine, credentials: FakeCredentialResolver, vendor: 'openai' | 'ultravox'): string {
  return engine.sipUriOf(credentials.defaultCredential(vendor) as Credential);
}

describe("the operator's trunk at each carrier (QUESTIONS.md Q12)", () => {
  let h: Setup;

  beforeEach(async () => {
    await database.ready();
    await core((trx) => trx.deleteFrom('core.trunks').execute());
    h = setUp();
  });

  it('makes it in the operator account with its row, pointed at the active engine, then asks the carrier nothing while it points there', async () => {
    const pass = await keepPlatformTrunks(h.services, NAME);
    expect(pass).toEqual({
      origination: [{ uri: sipOf(h.gptLive, h.credentials, 'openai'), priority: 0 }],
      made: ['twilio'],
      changed: [],
      unchanged: [],
      problems: [],
    });
    const [trunk] = h.carrier.trunks;
    expect(h.carrier.trunks).toHaveLength(1);
    expect(trunk).toMatchObject({
      name: NAME,
      account: 'env:twilio',
      origination: [{ uri: sipOf(h.gptLive, h.credentials, 'openai'), priority: 0 }],
      termination: null,
      disasterRecoveryUrl: null,
    });
    const rows = await platformRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      org_id: null,
      name: NAME,
      carrier: 'twilio',
      carrier_trunk_id: trunk?.carrierTrunkId,
      credential_id: 'env:twilio',
      origination: [{ uri: sipOf(h.gptLive, h.credentials, 'openai'), priority: 0 }],
      termination_uri: null,
      disaster_recovery_url: null,
    });

    const before = ensures(h.carrier);
    const again = await keepPlatformTrunks(h.services, NAME);
    expect(again.unchanged).toEqual(['twilio']);
    expect(again.made).toEqual([]);
    expect(again.changed).toEqual([]);
    expect(ensures(h.carrier)).toBe(before);
    expect(await platformRows()).toHaveLength(1);
    expect(h.errors).toEqual([]);
  });

  it('lists a Ready fallback after the active engine, and puts the new active one first after a switch (7.3)', async () => {
    await keepPlatformTrunks(h.services, NAME);
    const gpt = sipOf(h.gptLive, h.credentials, 'openai');
    const uv = sipOf(h.ultravox, h.credentials, 'ultravox');

    h.lookup.setBinding(binding('voice.inbound', { 'gpt-live': 'live', ultravox: 'ready' }, 'gpt-live'));
    later();
    const ready = await keepPlatformTrunks(h.services, NAME);
    expect(ready.changed).toEqual(['twilio']);
    expect(ready.origination).toEqual([
      { uri: gpt, priority: 0 },
      { uri: uv, priority: 1 },
    ]);
    expect(h.carrier.trunks[0]?.origination).toEqual(ready.origination);

    h.lookup.switchTo('voice.inbound', 'ultravox', { by: 'auto', reason: 'the breaker on gpt-live opened (7.3)' });
    later();
    const switched = await keepPlatformTrunks(h.services, NAME);
    expect(switched.changed).toEqual(['twilio']);
    expect(switched.origination).toEqual([
      { uri: uv, priority: 0 },
      { uri: gpt, priority: 1 },
    ]);
    expect(h.carrier.trunks[0]?.origination).toEqual(switched.origination);
    const rows = await platformRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.origination).toEqual(switched.origination);
    expect(h.carrier.trunks).toHaveLength(1);
  });

  it("follows a change of the operator's OpenAI project", async () => {
    await keepPlatformTrunks(h.services, NAME);
    h.openai.current = { ...h.openai.current, projectId: 'proj_placeholder_moved' } as Credential;
    const pass = await keepPlatformTrunks(h.services, NAME);
    expect(pass.changed).toEqual(['twilio']);
    expect(pass.origination).toEqual([{ uri: h.gptLive.sipUriOf(h.openai.current), priority: 0 }]);
    expect(h.carrier.trunks[0]?.origination).toEqual(pass.origination);
  });

  it("leaves the safety net's URL, the termination and every organization's trunk as they are", async () => {
    await keepPlatformTrunks(h.services, NAME);
    const safetyNet = 'https://safety-net.example.test/safety-net';
    // The safety net points the trunk at its Function (W1-SAFE's pointTrunks): at the carrier, then the row.
    const operatorCarrier = h.lookup.adapter('carrier', 'twilio', {
      credential: h.credentials.defaultCredential('twilio') as Credential,
    });
    await operatorCarrier?.ensureTrunk({ name: NAME, disasterRecoveryUrl: safetyNet });
    await core((trx) => trx.updateTable('core.trunks').set({ disaster_recovery_url: safetyNet }).execute());
    // An organization's own trunk, which W1-API's chooseTrunk keeps.
    await database.seedOrg('org_trunk_owner');
    const orgOrigination = [{ uri: 'sip:proj_placeholder_org@sip.example.test;transport=tls', priority: 0 }];
    await core(async (trx) => {
      await trx
        .insertInto('core.trunks')
        .values({
          id: 'trunk_org_owner',
          org_id: 'org_trunk_owner',
          name: 'voice-org_trunk_owner',
          carrier: 'twilio',
          carrier_trunk_id: 'twilio-trunk-org',
          credential_id: 'env:twilio',
          origination: JSON.stringify(orgOrigination),
          disaster_recovery_url: safetyNet,
        })
        .execute();
    });

    h.lookup.setBinding(binding('voice.inbound', { 'gpt-live': 'live', ultravox: 'ready' }, 'gpt-live'));
    later();
    expect((await keepPlatformTrunks(h.services, NAME)).changed).toEqual(['twilio']);
    const trunk = h.carrier.trunks.find((candidate) => candidate.name === NAME);
    expect(trunk?.origination).toHaveLength(2);
    expect(trunk?.disasterRecoveryUrl).toBe(safetyNet);
    expect(trunk?.termination).toBeNull();
    const rows = await core((trx) => trx.selectFrom('core.trunks').selectAll().orderBy('id').execute());
    const platform = rows.find((row) => row.org_id === null);
    const own = rows.find((row) => row.org_id === 'org_trunk_owner');
    expect(platform?.origination).toHaveLength(2);
    expect(platform?.disaster_recovery_url).toBe(safetyNet);
    expect(own).toMatchObject({ origination: orgOrigination, disaster_recovery_url: safetyNet });
  });

  it('reports, and makes nothing, when the operator has no key for the engines; leaves an engine without one off', async () => {
    h.missing.add('env:openai');
    const none = await keepPlatformTrunks(h.services, NAME);
    expect(none.made).toEqual([]);
    expect(none.origination).toEqual([]);
    expect(none.problems).toHaveLength(2);
    expect(h.errors).toHaveLength(2);
    expect(h.errors[0]).toContain("the operator's openai credential is not configured");
    expect(h.carrier.trunks).toEqual([]);
    expect(await platformRows()).toEqual([]);

    // With a Ready fallback whose key is there, the trunk points at that one alone.
    h.lookup.setBinding(binding('voice.inbound', { 'gpt-live': 'live', ultravox: 'ready' }, 'gpt-live'));
    later();
    const fallback = await keepPlatformTrunks(h.services, NAME);
    expect(fallback.made).toEqual(['twilio']);
    expect(fallback.origination).toEqual([{ uri: sipOf(h.ultravox, h.credentials, 'ultravox'), priority: 0 }]);
  });

  it('reports, and makes nothing, when the operator has no key at the carrier', async () => {
    h.missing.add('env:twilio');
    const pass = await keepPlatformTrunks(h.services, NAME);
    expect(pass.made).toEqual([]);
    expect(pass.problems).toEqual(["the operator's twilio credential is not configured, so twilio has no trunk"]);
    expect(h.errors).toEqual([
      "platform trunk: the operator's twilio credential is not configured, so twilio has no trunk",
    ]);
    expect(h.carrier.requests()).toEqual([]);
    expect(await platformRows()).toEqual([]);
  });

  it("reports a carrier's refusal, writes no row, and makes the trunk on the next pass", async () => {
    h.carrier.failNext('ensureTrunk', 'unavailable');
    const failed = await keepPlatformTrunks(h.services, NAME);
    expect(failed.made).toEqual([]);
    expect(failed.problems).toHaveLength(1);
    expect(failed.problems[0]).toMatch(/^twilio: /);
    expect(h.errors).toHaveLength(1);
    expect(await platformRows()).toEqual([]);

    expect((await keepPlatformTrunks(h.services, NAME)).made).toEqual(['twilio']);
    expect(await platformRows()).toHaveLength(1);
  });

  it('refuses a second name in an account that has its trunk, and changes nothing there', async () => {
    await keepPlatformTrunks(h.services, NAME);
    const before = ensures(h.carrier);
    const renamed = await keepPlatformTrunks(h.services, 'voice-renamed');
    expect(renamed.made).toEqual([]);
    expect(renamed.changed).toEqual([]);
    expect(renamed.unchanged).toEqual([]);
    expect(renamed.problems).toEqual([
      "twilio: the operator's trunk in this account is named voice-test, not voice-renamed, so nothing is changed: set VOICE_PLATFORM_TRUNK_NAME back to voice-test, or rename the trunk (apps/server runbook)",
    ]);
    expect(h.errors).toHaveLength(1);
    expect(ensures(h.carrier)).toBe(before);
    expect(h.carrier.trunks.map((trunk) => trunk.name)).toEqual([NAME]);
    expect((await platformRows()).map((row) => row.name)).toEqual([NAME]);

    expect((await keepPlatformTrunks(h.services, NAME)).unchanged).toEqual(['twilio']);
  });

  it("reads this environment's trunk name, and the job makes nothing without one", async () => {
    expect(platformTrunkName({})).toBeUndefined();
    expect(platformTrunkName({ VOICE_PLATFORM_TRUNK_NAME: 'voice-staging' })).toBe('voice-staging');
    expect(() => platformTrunkName({ VOICE_PLATFORM_TRUNK_NAME: 'Voice_Staging' })).toThrow(
      'VOICE_PLATFORM_TRUNK_NAME',
    );

    const job = { services: h.services } as unknown as Parameters<typeof platformTrunkJob.run>[0];
    const saved = process.env.VOICE_PLATFORM_TRUNK_NAME;
    try {
      Reflect.deleteProperty(process.env, 'VOICE_PLATFORM_TRUNK_NAME');
      await platformTrunkJob.run(job);
      expect(h.carrier.requests()).toEqual([]);
      expect(await platformRows()).toEqual([]);

      process.env.VOICE_PLATFORM_TRUNK_NAME = 'voice-staging';
      await platformTrunkJob.run(job);
      expect(h.carrier.trunks.map((trunk) => trunk.name)).toEqual(['voice-staging']);
      expect((await platformRows()).map((row) => row.name)).toEqual(['voice-staging']);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, 'VOICE_PLATFORM_TRUNK_NAME');
      else process.env.VOICE_PLATFORM_TRUNK_NAME = saved;
    }
  });

  it('runs once a minute as one job, at most one waiting and one running (jobs.ts)', () => {
    expect(platformTrunkJob.name).toBe('server.platform_trunk');
    expect(platformTrunkJob.policy).toBe('stately');
    expect(platformTrunkJob.schedules).toEqual([{ cron: '* * * * *', tz: 'UTC', data: {} }]);
  });

  it("queues a pass for once every process's lookup reads a voice.inbound switch (compose.ts)", async () => {
    const sent: Array<{ name: string; data: unknown; startAfter: Date | undefined }> = [];
    const effect = platformTrunkSwitchEffect(async (definition, data, options) => {
      sent.push({ name: definition.name, data, startAfter: options?.startAfter });
      return 'job-1';
    });
    const at = new Date('2026-12-09T15:00:00.000Z');
    await effect({ dependency: 'voice.inbound', from: 'gpt-live', to: 'ultravox', by: 'auto', kind: 'automatic', at });

    expect(PLATFORM_TRUNK_AFTER_SWITCH_MS).toBe(2 * BINDING_LOOKUP.CACHE_TTL_MS);
    expect(sent).toEqual([
      { name: 'server.platform_trunk', data: {}, startAfter: new Date('2026-12-09T15:00:10.000Z') },
    ]);
  });
});
