// `/v1/numbers` (10.4 "Numbers"; 7.5 "Trunks"; briefs QUESTIONS.md Q13): numbers on offer, buying on
// the platform's trunk or the organization's own, the managed allowance, the organization's own carrier
// account that can't be used, releasing in the account that holds the number, and one organization
// kept from another.

import type { KitCaller } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeCarrier,
  FakeCredentialResolver,
  FakeFailover,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { orgTrunkName, usePublicOrigin } from '../src/numbers.ts';
import { keepOrgTrunks } from '../src/org-trunks.ts';
import { caller, type TestApi, testApi } from './api-harness.ts';
import { asOrg, asPlatform, ManualClock, madeUp, memoryLogger } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_numbers_a';
const OTHER = 'org_numbers_b';
const clock = new ManualClock();
const NOW = clock.now();
const ORIGIN = 'https://voice.test';
const SAFETY_NET = `${ORIGIN}/hooks/twilio/safety-net`;
const PLATFORM_TRUNK = 'trk_numbers_platform';
const OWN_SAFETY_NET = 'https://own-account.example.test/safety-net';

const CALLERS: Record<string, KitCaller> = {
  buyer: caller(['voice.agents.manage', 'voice.billing.manage'], ORG, NOW),
  agents: caller(['voice.agents.manage'], ORG, NOW),
  other: caller(['voice.agents.manage', 'voice.billing.manage'], OTHER, NOW),
};

let credentials: FakeCredentialResolver;
let failover: FakeFailover;
let carrier: FakeCarrier;
let limits: FakeBillingLimits;
let api: TestApi;

function managed(orgId: string, phoneNumbers: number): void {
  limits.seedAccount(orgId, {
    state: 'managed',
    managed: {
      allowances: { voiceMinutes: 100, textSegments: 10, transfers: 5, phoneNumbers },
      callLimitSeconds: null,
      outboundAllowed: true,
    },
  });
}

async function platformTrunk(): Promise<void> {
  const ref = await carrier.bound({ credential: credentials.defaultCredential('twilio') }).ensureTrunk({
    name: 'voice-platform',
    origination: [{ uri: 'sip:platform@sip.example.com', priority: 0 }],
    disasterRecoveryUrl: SAFETY_NET,
  });
  await asPlatform(database, 'core', (db) =>
    db
      .insertInto('core.trunks')
      .values({
        id: PLATFORM_TRUNK,
        org_id: null,
        carrier: 'twilio',
        carrier_trunk_id: ref.carrierTrunkId,
        credential_id: 'env:twilio',
        name: 'voice-platform',
        disaster_recovery_url: SAFETY_NET,
      })
      .execute(),
  );
}

function ownTwilio(orgId: string) {
  return credentials.save(
    {
      orgId,
      vendor: 'twilio',
      accountSid: madeUp('account'),
      apiKeySid: madeUp('key'),
      apiKeySecret: madeUp('key-secret'),
      authToken: madeUp('token'),
    },
    { status: 'valid' },
  );
}

function ownOpenAi(orgId: string) {
  return credentials.save(
    { orgId, vendor: 'openai', projectId: `proj_${orgId}`, apiKey: madeUp('key'), webhookSecret: madeUp('webhook') },
    { status: 'valid' },
  );
}

async function ownTrunkRow(orgId: string) {
  return asOrg(database, orgId, 'core', (db) =>
    db.selectFrom('core.trunks').selectAll().where('name', '=', orgTrunkName(orgId)).executeTakeFirstOrThrow(),
  );
}

/** The SIP address GPT-Live, the binding's first engine, has on the organization's trunk at the carrier. */
function firstEngineAt(orgId: string): string | undefined {
  return carrier.trunks.find((t) => t.name === orgTrunkName(orgId))?.origination[0]?.uri;
}

const gptLiveAt = (credential: Parameters<FakeVoiceEngine['sipUriOf']>[0]) =>
  new FakeVoiceEngine({ engine: 'gpt-live', credentials }).sipUriOf(credential);

beforeEach(async () => {
  await asPlatform(database, 'core', async (db) => {
    await db.deleteFrom('core.phone_numbers').where('org_id', 'like', 'org_numbers_%').execute();
    await db.deleteFrom('core.agents').where('org_id', 'like', 'org_numbers_%').execute();
    await db.deleteFrom('core.trunks').where('id', '=', PLATFORM_TRUNK).execute();
    await db.deleteFrom('core.trunks').where('org_id', 'like', 'org_numbers_%').execute();
    await db.deleteFrom('core.orgs').where('id', 'like', 'org_numbers_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  credentials = new FakeCredentialResolver();
  carrier = new FakeCarrier({ credentials });
  limits = new FakeBillingLimits({ now: clock.now });
  const engine = (id: 'gpt-live' | 'ultravox') => (bind: unknown) =>
    new FakeVoiceEngine({ engine: id, credentials, ...(bind === undefined ? {} : { bind: bind as never }) });
  const adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('carrier.numbers', ['twilio']), fakeBinding('voice.inbound', ['gpt-live', 'ultravox'])],
    adapters: {
      'carrier.numbers': { twilio: (bind) => carrier.bound(bind) },
      'voice.inbound': { 'gpt-live': engine('gpt-live'), ultravox: engine('ultravox') },
    },
  });
  failover = new FakeFailover({ lookup: adapters, credentials, now: clock.now });
  api = testApi(database, clock, CALLERS, { credentials, limits, failover }, { adapters });
  usePublicOrigin(api.services, ORIGIN);
  await platformTrunk();
});

describe('/v1/numbers', () => {
  it('lists numbers on offer in Canada by default, and refuses a country not sold in', async () => {
    const res = await api.call('GET', '/v1/numbers/available?area_code=514', 'agents');
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      { phone: '+15145550101', locality: null, region: null },
      { phone: '+15145550102', locality: null, region: null },
    ]);
    expect((await api.call('GET', '/v1/numbers/available?country=US&limit=1', 'agents')).body.items).toHaveLength(1);
    expect((await api.call('GET', '/v1/numbers/available?country=GB', 'agents')).status).toBe(422);
  });

  it('buys on the platform trunk with the text URL of the account, within the managed allowance', async () => {
    managed(ORG, 1);
    expect((await api.call('POST', '/v1/numbers', 'agents', { phone: '+15145550101' })).status).toBe(403);
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phone: '+15145550101', agent_id: null, verified_caller_id: true });
    expect(carrier.numbers).toHaveLength(1);
    expect(carrier.numbers[0]).toMatchObject({
      account: 'env:twilio',
      e164: '+15145550101',
      smsUrl: `${ORIGIN}/hooks/twilio/rt_env_twilio/sms`,
    });
    const row = await asOrg(database, ORG, 'core', (db) =>
      db.selectFrom('core.phone_numbers').selectAll().where('id', '=', res.body.id).executeTakeFirstOrThrow(),
    );
    expect(row).toMatchObject({ trunk_id: PLATFORM_TRUNK, credential_id: 'env:twilio', carrier: 'twilio' });
    const full = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550102' });
    expect(full.status).toBe(403);
    expect(full.body).toMatchObject({ code: 'plan_required', limit: 'phone_numbers' });
    expect(carrier.numbers).toHaveLength(1);
    const list = await api.call('GET', '/v1/numbers', 'agents');
    expect(list.body.items.map((n: { phone: string }) => n.phone)).toEqual(['+15145550101']);
    expect((await api.call('GET', '/v1/numbers', 'other')).body.items).toEqual([]);
  });

  it('refuses a number on a tier without one, naming the tier that has it', async () => {
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'plan_required', limit: 'phone_numbers', plan: { key: 'starter' } });
    expect(carrier.numbers).toEqual([]);
  });

  it('buys the numbers a paid tier has, and no more', async () => {
    limits.seedAccount(ORG, { state: 'active', plan: 'starter' });
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).status).toBe(201);
    const more = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550102' });
    expect(more.status).toBe(403);
    expect(more.body).toMatchObject({ code: 'plan_required', limit: 'phone_numbers' });
    expect(carrier.numbers).toHaveLength(1);
  });

  it('refuses an agent the organization does not have', async () => {
    managed(ORG, 2);
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101', agent_id: 'agt_nobody' });
    expect(res.status).toBe(404);
    expect(carrier.numbers).toEqual([]);
  });

  it('buys in the organization’s own carrier account, on a trunk of its own with that account’s safety net (briefs Q13)', async () => {
    managed(ORG, 2);
    const own = ownTwilio(ORG);
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+14165550101' });
    expect(res.status).toBe(201);
    const trunk = await ownTrunkRow(ORG);
    // No disaster recovery URL from here: the safety net's sync gives it the account's own (QUESTIONS.md Q34).
    expect(trunk).toMatchObject({ org_id: ORG, credential_id: own.id, disaster_recovery_url: null });
    expect(carrier.trunks.find((t) => t.name === orgTrunkName(ORG))).toMatchObject({
      account: own.id,
      disasterRecoveryUrl: null,
    });
    expect(carrier.numbers).toHaveLength(1);
    expect(carrier.numbers[0]).toMatchObject({
      account: own.id,
      smsUrl: `${ORIGIN}/hooks/twilio/${own.routeToken}/sms`,
    });
    // The sync points the trunk at the account's own Function; buying again keeps that URL.
    await carrier
      .bound({ credential: own })
      .ensureTrunk({ name: orgTrunkName(ORG), disasterRecoveryUrl: OWN_SAFETY_NET });
    await asOrg(database, ORG, 'core', (db) =>
      db.updateTable('core.trunks').set({ disaster_recovery_url: OWN_SAFETY_NET }).where('id', '=', trunk.id).execute(),
    );
    const second = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+14165550102' });
    expect(second.status).toBe(201);
    const trunks = await asOrg(database, ORG, 'core', (db) => db.selectFrom('core.trunks').selectAll().execute());
    expect(trunks.map((row) => [row.id, row.disaster_recovery_url])).toEqual([[trunk.id, OWN_SAFETY_NET]]);
    expect(carrier.trunks.find((t) => t.name === orgTrunkName(ORG))?.disasterRecoveryUrl).toBe(OWN_SAFETY_NET);
  });

  it('gives a trunk of its own in the operator’s account the platform trunk’s safety net (QUESTIONS.md Q34)', async () => {
    managed(ORG, 1);
    const key = ownOpenAi(ORG);
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' });
    expect(res.status).toBe(201);
    const trunk = await ownTrunkRow(ORG);
    expect(trunk).toMatchObject({ credential_id: 'env:twilio', disaster_recovery_url: SAFETY_NET });
    expect(carrier.trunks.find((t) => t.name === orgTrunkName(ORG))).toMatchObject({
      account: 'env:twilio',
      disasterRecoveryUrl: SAFETY_NET,
    });
    expect(firstEngineAt(ORG)).toBe(gptLiveAt(key));
  });

  it('keeps buying onto the trunk of its own while its key is refused, so the keeper brings the number back (Q34)', async () => {
    managed(ORG, 2);
    const key = ownOpenAi(ORG);
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).status).toBe(201);
    const trunk = await ownTrunkRow(ORG);
    credentials.setStatus(key.id, 'invalid');
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550102' })).status).toBe(201);
    const numbers = await asOrg(database, ORG, 'core', (db) =>
      db.selectFrom('core.phone_numbers').select(['e164', 'trunk_id']).orderBy('e164').execute(),
    );
    expect(numbers).toEqual([
      { e164: '+15145550101', trunk_id: trunk.id },
      { e164: '+15145550102', trunk_id: trunk.id },
    ]);
    // Bought while the key is refused, the trunk points at the operator's project, as the keeper has it.
    expect(firstEngineAt(ORG)).toBe(gptLiveAt(credentials.defaultCredential('openai')));
    credentials.setStatus(key.id, 'valid');
    expect((await keepOrgTrunks(api.services, { orgIds: [ORG] })).changed).toEqual([trunk.id]);
    expect(firstEngineAt(ORG)).toBe(gptLiveAt(key));
  });

  it('answers 503 while its own carrier account can’t be used, never buying in the operator’s', async () => {
    managed(ORG, 2);
    const own = ownTwilio(ORG);
    credentials.setStatus(own.id as never, 'invalid');
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+14165550101' });
    expect(res.status).toBe(503);
    expect(carrier.numbers).toEqual([]);
  });

  it('answers 503 without the platform trunk or the public origin', async () => {
    managed(ORG, 2);
    usePublicOrigin(api.services, undefined);
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).status).toBe(503);
    usePublicOrigin(api.services, ORIGIN);
    await asPlatform(database, 'core', (db) => db.deleteFrom('core.trunks').where('id', '=', PLATFORM_TRUNK).execute());
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).status).toBe(503);
    expect(carrier.numbers).toEqual([]);
  });

  it('releases at the carrier a number it can’t keep', async () => {
    managed(ORG, 2);
    managed(OTHER, 2);
    expect((await api.call('POST', '/v1/numbers', 'other', { phone: '+15145550101' })).status).toBe(201);
    // Recorded for another organization meanwhile: the carrier sells the same number twice in this fake.
    await asPlatform(database, 'core', (db) =>
      db.updateTable('core.phone_numbers').set({ e164: '+15145550102' }).where('org_id', '=', OTHER).execute(),
    );
    const res = await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550102' });
    expect(res.status).toBe(409);
    expect(carrier.numbers.map((n) => n.e164)).toEqual(['+15145550101']);
  });

  it('a carrier refusal is 409 and an outage 503', async () => {
    managed(ORG, 2);
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+19995550100' })).status).toBe(409);
    carrier.failNext('buyNumber', 'unavailable');
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).status).toBe(503);
    // Both ran through withFailover on the operator's account: the outage counts toward its breaker.
    expect(failover.samples.map((s) => ({ adapter: s.adapter, account: s.account.kind, ok: s.ok }))).toEqual([
      { adapter: 'twilio', account: 'default', ok: false },
      { adapter: 'twilio', account: 'default', ok: false },
    ]);
    expect(failover.samples.map((s) => (s.ok ? null : s.failure))).toEqual(['invalid_request', 'unavailable']);
  });

  it('writes down why the carrier failed, without the number, while the customer only reads to try again', async () => {
    managed(ORG, 2);
    const { lines, logger } = memoryLogger();
    api.services.logger = logger;
    carrier.failNext('searchNumbers', 'auth');
    const search = await api.call('GET', '/v1/numbers/available?country=CA', 'buyer');
    expect(search.status).toBe(503);
    expect(search.body.detail).toBe("The carrier couldn't list numbers just now. Try again in a minute.");
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: '+19995550100' })).status).toBe(409);
    expect(lines.map(({ level, msg, org_id, carrier: at, kind }) => ({ level, msg, org_id, at, kind }))).toEqual([
      { level: 'warn', msg: "the carrier couldn't list numbers", org_id: ORG, at: 'twilio', kind: 'auth' },
      {
        level: 'warn',
        msg: "the carrier couldn't sell that number",
        org_id: ORG,
        at: 'twilio',
        kind: 'invalid_request',
      },
    ]);
    expect(lines.every((line) => typeof line.error_message === 'string' && line.error_message !== '')).toBe(true);
    expect(JSON.stringify(lines)).not.toContain('9995550100');
  });

  it('releases a number in the account that holds it, and treats one already gone as released', async () => {
    managed(ORG, 3);
    const a = (await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).body.id;
    const b = (await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550102' })).body.id;
    expect((await api.call('DELETE', `/v1/numbers/${a}`, 'other')).status).toBe(404);
    expect((await api.call('DELETE', `/v1/numbers/${a}`, 'buyer')).status).toBe(204);
    expect(carrier.numbers.map((n) => n.e164)).toEqual(['+15145550102']);
    const held = carrier.numbers[0];
    await carrier.bound({ credential: credentials.defaultCredential('twilio') }).releaseNumber(held?.numberId ?? '');
    expect((await api.call('DELETE', `/v1/numbers/${b}`, 'buyer')).status).toBe(204);
    expect((await api.call('GET', '/v1/numbers', 'agents')).body.items).toEqual([]);
  });

  it('gives a number to another agent, or to none, without the permission to buy', async () => {
    managed(ORG, 1);
    const agent = async (orgId: string, id: string, deletedAt: Date | null = null) => {
      await asOrg(database, orgId, 'core', (db) =>
        db
          .insertInto('core.agents')
          .values({ id, org_id: orgId, name: id, languages: ['en-CA'], deleted_at: deletedAt })
          .execute(),
      );
    };
    await agent(ORG, 'agt_numbers_day');
    await agent(ORG, 'agt_numbers_gone', NOW);
    await agent(OTHER, 'agt_numbers_theirs');
    const id = (await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).body.id;
    const given = await api.call('PATCH', `/v1/numbers/${id}`, 'agents', { agent_id: 'agt_numbers_day' });
    expect(given.status).toBe(200);
    expect(given.body).toMatchObject({ id, phone: '+15145550101', agent_id: 'agt_numbers_day' });
    expect((await api.call('GET', '/v1/numbers', 'agents')).body.items[0].agent_id).toBe('agt_numbers_day');
    // An agent that is deleted, another organization's, or made up is refused, and the number keeps its agent.
    for (const agentId of ['agt_numbers_gone', 'agt_numbers_theirs', 'agt_nobody']) {
      expect((await api.call('PATCH', `/v1/numbers/${id}`, 'agents', { agent_id: agentId })).status).toBe(404);
    }
    expect((await api.call('PATCH', `/v1/numbers/${id}`, 'agents', {})).status).toBe(422);
    expect((await api.call('PATCH', `/v1/numbers/${id}`, 'other', { agent_id: null })).status).toBe(404);
    expect((await api.call('GET', '/v1/numbers', 'agents')).body.items[0].agent_id).toBe('agt_numbers_day');
    const none = await api.call('PATCH', `/v1/numbers/${id}`, 'agents', { agent_id: null });
    expect(none.status).toBe(200);
    expect(none.body.agent_id).toBeNull();
    expect((await api.call('PATCH', '/v1/numbers/pn_nothing', 'agents', { agent_id: null })).status).toBe(404);
  });

  it('keeps a number whose release the carrier could not do', async () => {
    managed(ORG, 2);
    const id = (await api.call('POST', '/v1/numbers', 'buyer', { phone: '+15145550101' })).body.id;
    carrier.failNext('releaseNumber', 'timeout');
    expect((await api.call('DELETE', `/v1/numbers/${id}`, 'buyer')).status).toBe(503);
    expect((await api.call('GET', '/v1/numbers', 'agents')).body.items).toHaveLength(1);
  });
});
