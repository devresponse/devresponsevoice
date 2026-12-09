// The keeper of the organizations' trunks (7.5 "Trunks"; apps/server QUESTIONS.md Q11; QUESTIONS.md
// Q34): a trunk follows its organization's OpenAI key going refused and back, in the account that holds
// it and keeping its safety net; an unchanged trunk asks the carrier nothing; a carrier refusal is
// logged, changes no row and is tried again by the next pass; one organization's change leaves
// another's trunk and the operator's own alone; and the job runs every minute, one pass at a time.
// Every pass names this file's organizations, since other test files keep trunks of their own in the
// same database at the same time.

import type { Services } from '@devresponse/voice-api-kit';
import type { Credential } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeCarrier,
  FakeCredentialResolver,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { jobs, keepOrgTrunksJob } from '../src/jobs.ts';
import { chooseTrunk, orgTrunkName } from '../src/numbers.ts';
import { keepOrgTrunks } from '../src/org-trunks.ts';
import { ManualClock, madeUp, memoryLogger, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const clock = new ManualClock();
const ORG = 'org_trunks_a';
const OTHER = 'org_trunks_b';
const ORGS = [ORG, OTHER];
const PLATFORM_TRUNK = 'trk_trunks_platform';
const PLATFORM_NAME = 'voice-platform-trunks-test';
const PLATFORM_ORIGINATION = [{ uri: 'sip:platform@sip.example.test', priority: 0 }];
const SAFETY_NET = 'https://voice.test/hooks/twilio/safety-net';
const OWN_SAFETY_NET = 'https://own-account.example.test/safety-net';

let credentials: FakeCredentialResolver;
let carrier: FakeCarrier;
let sip: FakeVoiceEngine;
let log: ReturnType<typeof memoryLogger>;
let s: Services;

function ownOpenAi(orgId: string, projectId: string): Credential {
  return credentials.save(
    { orgId, vendor: 'openai', projectId, apiKey: madeUp('key'), webhookSecret: madeUp('webhook') },
    { status: 'valid' },
  );
}

function ownTwilio(orgId: string): Credential {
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

/** Where a trunk on this credential's project sends its calls. */
function at(credential: Credential) {
  return [{ uri: sip.sipUriOf(credential), priority: 0 }];
}

const operatorProject = () => at(credentials.defaultCredential('openai'));

/** The organization's trunk as chooseTrunk makes it when a number is bought in this account. */
async function trunkFor(orgId: string, account: Credential): Promise<string> {
  const choice = await chooseTrunk(s, orgId, carrier.bound({ credential: account }), account);
  return choice.id;
}

async function rowOf(orgId: string, id: string) {
  return withOrg(database.db, orgId, (tx) =>
    orgDb(tx).selectFrom('trunks').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
  );
}

function atCarrier(account: Credential, name: string) {
  return carrier.trunks.find((trunk) => trunk.account === account.id && trunk.name === name);
}

function trunkRequests(): number {
  return carrier.requests().filter((request) => request.method === 'ensureTrunk').length;
}

beforeEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    await db.deleteFrom('trunks').where('id', '=', PLATFORM_TRUNK).execute();
    await db.deleteFrom('trunks').where('org_id', 'in', ORGS).execute();
    await db.deleteFrom('orgs').where('id', 'in', ORGS).execute();
  });
  await database.seedOrg(ORG, { name: 'Acme' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  credentials = new FakeCredentialResolver({ now: clock.now });
  carrier = new FakeCarrier({ credentials });
  sip = new FakeVoiceEngine({ engine: 'gpt-live', credentials });
  const adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('carrier.numbers', ['twilio']), fakeBinding('voice.inbound', ['gpt-live'])],
    adapters: {
      'carrier.numbers': { twilio: (bind) => carrier.bound(bind) },
      'voice.inbound': {
        'gpt-live': (bind) =>
          new FakeVoiceEngine({ engine: 'gpt-live', credentials, ...(bind === undefined ? {} : { bind }) }),
      },
    },
  });
  log = memoryLogger();
  s = servicesFor(database, { now: clock.now, logger: log.logger, adapters, domains: { credentials } });
  // The operator's own trunk, which the server keeps (apps/server src/platform-trunk.ts).
  const operator = credentials.defaultCredential('twilio');
  const ref = await carrier.bound({ credential: operator }).ensureTrunk({
    name: PLATFORM_NAME,
    origination: PLATFORM_ORIGINATION,
    disasterRecoveryUrl: SAFETY_NET,
  });
  await withPlatform(database.db, (tx) =>
    platformDb(tx)
      .insertInto('trunks')
      .values({
        id: PLATFORM_TRUNK,
        org_id: null,
        name: PLATFORM_NAME,
        carrier: 'twilio',
        carrier_trunk_id: ref.carrierTrunkId,
        credential_id: operator.id,
        origination: JSON.stringify(PLATFORM_ORIGINATION),
        disaster_recovery_url: SAFETY_NET,
      })
      .execute(),
  );
});

describe('the keeper of the organizations’ trunks', () => {
  it('points a trunk at the operator’s project while the key is refused, and back once it passes again', async () => {
    const key = ownOpenAi(ORG, 'proj_acme');
    const operator = credentials.defaultCredential('twilio');
    const id = await trunkFor(ORG, operator);
    expect((await rowOf(ORG, id)).origination).toEqual(at(key));

    const asked = trunkRequests();
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [], unchanged: [id], failed: [] });
    expect(trunkRequests()).toBe(asked);

    credentials.setStatus(key.id, 'invalid');
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [id], unchanged: [], failed: [] });
    expect((await rowOf(ORG, id)).origination).toEqual(operatorProject());
    expect(atCarrier(operator, orgTrunkName(ORG))).toMatchObject({
      origination: operatorProject(),
      disasterRecoveryUrl: SAFETY_NET,
    });
    expect(log.lines.find((line) => line.msg === 'organization trunk origination changed')).toMatchObject({
      org_id: ORG,
      trunk_id: id,
      carrier: 'twilio',
      name: orgTrunkName(ORG),
      own: [],
      operator: ['gpt-live'],
    });

    // Nothing to change: the carrier is asked nothing.
    const after = trunkRequests();
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [], unchanged: [id], failed: [] });
    expect(trunkRequests()).toBe(after);

    credentials.setStatus(key.id, 'valid');
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [id], unchanged: [], failed: [] });
    expect((await rowOf(ORG, id)).origination).toEqual(at(key));
    expect(atCarrier(operator, orgTrunkName(ORG))).toMatchObject({ origination: at(key) });
    expect(log.lines.filter((line) => line.msg === 'organization trunk origination changed').at(-1)).toMatchObject({
      own: ['gpt-live'],
      operator: [],
    });
  });

  it('moves the same way while the breaker on the key’s account is open, as after a quota failure', async () => {
    const key = ownOpenAi(ORG, 'proj_acme');
    const operator = credentials.defaultCredential('twilio');
    const id = await trunkFor(ORG, operator);
    credentials.setBreakerOpen(key.id, true);
    expect((await keepOrgTrunks(s, { orgIds: ORGS })).changed).toEqual([id]);
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(operatorProject());
    credentials.setBreakerOpen(key.id, false);
    expect((await keepOrgTrunks(s, { orgIds: ORGS })).changed).toEqual([id]);
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(at(key));
  });

  it('keeps the trunk on the operator’s project while that breaker is half-open, leaving its probe to real work', async () => {
    const key = ownOpenAi(ORG, 'proj_acme');
    const operator = credentials.defaultCredential('twilio');
    const id = await trunkFor(ORG, operator);
    credentials.setBreakerOpen(key.id, true);
    expect((await keepOrgTrunks(s, { orgIds: ORGS })).changed).toEqual([id]);
    // OPEN_MS has passed: the breaker lets one caller through as its probe.
    credentials.setBreakerHalfOpen(key.id);
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [], unchanged: [id], failed: [] });
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [], unchanged: [id], failed: [] });
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(operatorProject());
    // The passes took no probe place: the next work that reports an outcome, such as a call's summary,
    // gets the organization's key as the probe, and the one after it the default.
    expect((await credentials.credentialFor(ORG, 'openai')).id).toBe(key.id);
    expect((await credentials.credentialFor(ORG, 'openai')).source).toBe('default');
    // Once that probe's sample closes the breaker, the next pass points the trunk back.
    credentials.setBreakerOpen(key.id, false);
    expect((await keepOrgTrunks(s, { orgIds: ORGS })).changed).toEqual([id]);
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(at(key));
  });

  it('logs a carrier refusal, changes no row, and changes the trunk at the next pass', async () => {
    const key = ownOpenAi(ORG, 'proj_acme');
    const operator = credentials.defaultCredential('twilio');
    const id = await trunkFor(ORG, operator);
    credentials.setStatus(key.id, 'invalid');
    carrier.failNext('ensureTrunk', 'unavailable');
    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [], unchanged: [], failed: [id] });
    expect((await rowOf(ORG, id)).origination).toEqual(at(key));
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(at(key));
    const line = log.lines.find(
      (entry) => entry.msg === 'organization trunk left as it was; the next pass tries again',
    );
    expect(line).toMatchObject({ level: 'error', org_id: ORG, trunk_id: id, carrier: 'twilio' });
    expect(String(line?.error)).toContain('unavailable');

    expect(await keepOrgTrunks(s, { orgIds: ORGS })).toEqual({ changed: [id], unchanged: [], failed: [] });
    expect((await rowOf(ORG, id)).origination).toEqual(operatorProject());
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(operatorProject());
  });

  it('changes a trunk in the organization’s own carrier account there, and leaves the others alone', async () => {
    const key = ownOpenAi(ORG, 'proj_acme');
    const otherKey = ownOpenAi(OTHER, 'proj_beta');
    const operator = credentials.defaultCredential('twilio');
    const otherAccount = ownTwilio(OTHER);
    const id = await trunkFor(ORG, operator);
    const otherId = await trunkFor(OTHER, otherAccount);
    // The safety net points the trunks of the organization's own account at that account's Function.
    await carrier
      .bound({ credential: otherAccount })
      .ensureTrunk({ name: orgTrunkName(OTHER), disasterRecoveryUrl: OWN_SAFETY_NET });

    credentials.setStatus(otherKey.id, 'invalid');
    const asked = carrier.requests().length;
    const pass = await keepOrgTrunks(s, { orgIds: ORGS });
    expect(pass).toEqual({ changed: [otherId], unchanged: [id], failed: [] });
    expect(carrier.requests().slice(asked)).toEqual([
      { method: 'ensureTrunk', credential: { id: otherAccount.id, version: otherAccount.version } },
    ]);
    expect(atCarrier(otherAccount, orgTrunkName(OTHER))).toMatchObject({
      origination: operatorProject(),
      disasterRecoveryUrl: OWN_SAFETY_NET,
    });
    expect((await rowOf(OTHER, otherId)).origination).toEqual(operatorProject());

    // The first organization's trunk and the operator's own are as they were.
    expect(atCarrier(operator, orgTrunkName(ORG))?.origination).toEqual(at(key));
    expect((await rowOf(ORG, id)).origination).toEqual(at(key));
    expect(atCarrier(operator, PLATFORM_NAME)?.origination).toEqual(PLATFORM_ORIGINATION);
    const platform = await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .selectFrom('trunks')
        .select('origination')
        .where('id', '=', PLATFORM_TRUNK)
        .executeTakeFirstOrThrow(),
    );
    expect(platform.origination).toEqual(PLATFORM_ORIGINATION);
  });

  it('logs and leaves a trunk whose account’s credential was removed, and keeps the others', async () => {
    const key = ownOpenAi(ORG, 'proj_acme');
    const otherKey = ownOpenAi(OTHER, 'proj_beta');
    const operator = credentials.defaultCredential('twilio');
    const otherAccount = ownTwilio(OTHER);
    const id = await trunkFor(ORG, operator);
    const otherId = await trunkFor(OTHER, otherAccount);
    // The other organization removed its own carrier account, which holds its trunk.
    credentials.remove(otherAccount.id);
    credentials.setStatus(key.id, 'invalid');
    credentials.setStatus(otherKey.id, 'invalid');
    const pass = await keepOrgTrunks(s, { orgIds: ORGS });
    expect(pass).toEqual({ changed: [id], unchanged: [], failed: [otherId] });
    const line = log.lines.find(
      (entry) => entry.msg === 'organization trunk left as it was; the next pass tries again',
    );
    expect(line).toMatchObject({ org_id: OTHER, trunk_id: otherId });
    expect(String(line?.error)).toContain(otherAccount.id);
    expect((await rowOf(OTHER, otherId)).origination).toEqual(at(otherKey));
  });

  it('runs every minute, one pass at a time and at most one waiting, and is not retried', () => {
    expect(jobs).toContain(keepOrgTrunksJob);
    expect(keepOrgTrunksJob.name).toBe('orgs.keep_trunks');
    expect(keepOrgTrunksJob.policy).toBe('stately');
    expect(keepOrgTrunksJob.retry.limit).toBe(0);
    expect(keepOrgTrunksJob.schedules).toEqual([{ cron: '* * * * *', tz: 'UTC', data: {} }]);
  });
});
