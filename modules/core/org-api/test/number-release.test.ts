// Phone numbers a plan has no room for any more (docs/design/billing-design.md, section 3): kept for 30
// days, two warnings, then released at the carrier, and nothing of the organization's own.

import type { KitCaller } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeCarrier,
  FakeCredentialResolver,
  FakeFailover,
  FakeMailer,
  FakePeopleDirectory,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { jobs, releaseNumbersDueJob, releaseNumbersJob } from '../src/jobs.ts';
import { lookAtNumbers, type NumbersLook, orgsWithNumbers } from '../src/number-release.ts';
import { usePublicOrigin } from '../src/numbers.ts';
import { caller, type TestApi, testApi } from './api-harness.ts';
import { asOrg, asPlatform, ManualClock, madeUp, memoryLogger } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_release_a';
const OTHER = 'org_release_b';
const DAY_MS = 86_400_000;
const START = '2026-12-09T15:10:00.000Z';

let clock: ManualClock;
let credentials: FakeCredentialResolver;
let carrier: FakeCarrier;
let limits: FakeBillingLimits;
let people: FakePeopleDirectory;
let mailer: FakeMailer;
let api: TestApi;
let log: ReturnType<typeof memoryLogger>;

const agreed = (orgId: string, phoneNumbers: number): void =>
  limits.seedAccount(orgId, {
    state: 'managed',
    managed: {
      allowances: { voiceMinutes: 100, textSegments: 10, transfers: 5, phoneNumbers },
      callLimitSeconds: null,
      outboundAllowed: true,
    },
  });
const onPlan = (plan: string): void => limits.seedAccount(ORG, { state: 'active', plan });
const onFree = (): void => limits.seedAccount(ORG, { state: 'free' });

/** Buys the numbers one day apart, so the first is the oldest. */
async function buys(...phones: string[]): Promise<void> {
  agreed(ORG, 10);
  for (const [index, phone] of phones.entries()) {
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone })).status).toBe(201);
    const created = new Date(Date.parse(START) - (100 - index) * DAY_MS);
    await asOrg(database, ORG, 'core', (db) =>
      db.updateTable('core.phone_numbers').set({ created_at: created }).where('e164', '=', phone).execute(),
    );
  }
}
const look = (): Promise<NumbersLook> => lookAtNumbers(api.services, ORG, log.logger);
/** The daily look on each of the next days; the last answer. */
async function days(count: number): Promise<NumbersLook> {
  let last: NumbersLook = { warned: 0, released: 0 };
  for (let day = 0; day < count; day += 1) {
    clock.advance(DAY_MS);
    last = await look();
  }
  return last;
}
const numbers = async (): Promise<Array<[string, string | null]>> => {
  const { items } = (await api.call('GET', '/v1/numbers', 'buyer')).body;
  const rows = items as Array<{ phone: string; releases_at: string | null }>;
  return rows
    .map(({ phone, releases_at }): [string, string | null] => [phone, releases_at?.slice(0, 10) ?? null])
    .sort(([a], [b]) => a.localeCompare(b));
};
const A = '+15145550101';
const B = '+15145550102';
const C = '+14165550101';

beforeEach(async () => {
  clock = new ManualClock(START);
  await asPlatform(database, 'core', async (db) => {
    await db.deleteFrom('core.phone_numbers').where('org_id', 'like', 'org_release_%').execute();
    await db.deleteFrom('core.trunks').where('id', '=', 'trk_release_platform').execute();
    await db.deleteFrom('core.trunks').where('org_id', 'like', 'org_release_%').execute();
    await db.deleteFrom('core.orgs').where('id', 'like', 'org_release_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  credentials = new FakeCredentialResolver();
  carrier = new FakeCarrier({ credentials });
  limits = new FakeBillingLimits({ now: clock.now });
  people = new FakePeopleDirectory({ now: clock.now });
  people.setPeople(ORG, 'billing_managers', [{ userId: 'owner', email: 'owner@example.com', name: null }]);
  mailer = new FakeMailer();
  log = memoryLogger();
  const adapters = new FakeAdapterLookup({
    bindings: [
      fakeBinding('carrier.numbers', ['twilio']),
      fakeBinding('voice.inbound', ['gpt-live']),
      fakeBinding('email', ['fake']),
    ],
    adapters: {
      'carrier.numbers': { twilio: (bind) => carrier.bound(bind) },
      'voice.inbound': {
        'gpt-live': (bind: unknown) =>
          new FakeVoiceEngine({
            engine: 'gpt-live',
            credentials,
            ...(bind === undefined ? {} : { bind: bind as never }),
          }),
      },
      email: { fake: () => mailer },
    },
  });
  const failover = new FakeFailover({ lookup: adapters, credentials, now: clock.now });
  const callers: Record<string, KitCaller> = {
    buyer: caller(['voice.agents.manage', 'voice.billing.manage'], ORG, clock.now()),
  };
  // The test goes on for weeks, and one sign-in with it.
  for (const one of Object.values(callers)) one.expiresAt = new Date('2100-01-01T00:00:00Z');
  api = testApi(database, clock, callers, { credentials, limits, failover, people }, { adapters });
  usePublicOrigin(api.services, 'https://voice.test');
  const ref = await carrier.bound({ credential: credentials.defaultCredential('twilio') }).ensureTrunk({
    name: 'voice-platform',
    origination: [{ uri: 'sip:platform@sip.example.com', priority: 0 }],
    disasterRecoveryUrl: 'https://voice.test/hooks/twilio/safety-net',
  });
  await asPlatform(database, 'core', (db) =>
    db
      .insertInto('core.trunks')
      .values({
        id: 'trk_release_platform',
        org_id: null,
        carrier: 'twilio',
        carrier_trunk_id: ref.carrierTrunkId,
        credential_id: 'env:twilio',
        name: 'voice-platform',
        disaster_recovery_url: 'https://voice.test/hooks/twilio/safety-net',
      })
      .execute(),
  );
});

describe('phone numbers beyond the plan', () => {
  it('work for 30 days, with a warning at once and one a week before, and are then released', async () => {
    await buys(A, B, C);
    expect(await look()).toEqual({ warned: 0, released: 0 });
    onPlan('starter');
    expect(await look()).toEqual({ warned: 2, released: 0 });
    expect(await numbers()).toEqual([
      [C, '2027-01-08'],
      [A, null],
      [B, '2027-01-08'],
    ]);
    const [first] = mailer.sent;
    expect(first?.to).toEqual(['owner@example.com']);
    expect(first?.subject).toBe('Your phone numbers will be released on January 8, 2027');
    expect(first?.text).toContain(`${B}, ${C}.`);

    await days(22);
    expect(mailer.sent).toHaveLength(1);
    await days(1);
    expect(mailer.sent.map((mail) => mail.subject)).toEqual([
      'Your phone numbers will be released on January 8, 2027',
      'Last reminder: your phone numbers will be released on January 8, 2027',
    ]);
    expect(await days(6)).toEqual({ warned: 0, released: 0 });
    expect(carrier.numbers).toHaveLength(3);
    expect(await days(1)).toEqual({ warned: 0, released: 2 });
    expect(await numbers()).toEqual([[A, null]]);
    expect(carrier.numbers.map((number) => number.e164)).toEqual([A]);
    expect(await days(3)).toEqual({ warned: 0, released: 0 });
    expect(mailer.sent).toHaveLength(2);
  });

  it('stay when the plan gets room again, and are counted anew after', async () => {
    await buys(A, B);
    onFree();
    await look();
    await days(25);
    expect(mailer.sent).toHaveLength(2);
    onPlan('starter');
    await days(1);
    expect(await numbers()).toEqual([
      [A, null],
      [B, '2027-01-08'],
    ]);
    agreed(ORG, 2);
    await days(1);
    expect(await numbers()).toEqual([
      [A, null],
      [B, null],
    ]);
    onPlan('starter');
    await days(1);
    expect(await numbers()).toEqual([
      [A, null],
      [B, '2027-02-05'],
    ]);
    expect(mailer.sent).toHaveLength(3);
  });

  it('are never released before both warnings went out', async () => {
    await buys(A);
    onFree();
    mailer.failNext('unavailable');
    await expect(look()).rejects.toThrow();
    // Tried again a minute later: the same day, and one email.
    clock.advance(60_000);
    await look();
    expect(await numbers()).toEqual([[A, '2027-01-08']]);
    expect(mailer.sent).toHaveLength(1);
    // The job stood still for weeks: the last warning still leaves its week.
    clock.advance(40 * DAY_MS);
    expect(await look()).toEqual({ warned: 1, released: 0 });
    expect(mailer.sent.at(-1)?.subject).toBe('Last reminder: your phone number will be released on January 24, 2027');
    expect(await days(5)).toEqual({ warned: 0, released: 0 });
    expect(await days(1)).toEqual({ warned: 0, released: 1 });
  });

  it('are left alone while the organization is suspended', async () => {
    await buys(A);
    limits.seedAccount(ORG, { state: 'free', suspended: true });
    expect(await look()).toBe('suspended');
    expect(await numbers()).toEqual([[A, null]]);
  });

  it('keep their last week, and get the last warning again, after a suspension that went past their date', async () => {
    await buys(A);
    onFree();
    await look();
    await days(24);
    expect(mailer.sent).toHaveLength(2);
    // Nothing can be bought meanwhile.
    limits.seedAccount(ORG, { state: 'free', suspended: true });
    expect(await days(20)).toBe('suspended');
    onFree();
    expect(await days(1)).toEqual({ warned: 1, released: 0 });
    expect(mailer.sent.at(-1)?.subject).toBe('Last reminder: your phone number will be released on January 29, 2027');
    expect(mailer.sent).toHaveLength(3);
    expect(await days(5)).toEqual({ warned: 0, released: 0 });
    expect(await days(1)).toEqual({ warned: 0, released: 1 });
  });

  it('stay when a plan is bought while the one before them is released', async () => {
    await buys(A, B);
    onFree();
    await look();
    await days(29);
    const bound = carrier.bound.bind(carrier);
    carrier.bound = (binding) => {
      const one = bound(binding);
      const release = one.releaseNumber.bind(one);
      one.releaseNumber = async (id) => {
        await release(id);
        onPlan('starter');
      };
      return one;
    };
    expect(await days(1)).toEqual({ warned: 0, released: 1 });
    expect(await days(1)).toEqual({ warned: 0, released: 0 });
    expect(await numbers()).toEqual([[B, null]]);
  });

  it('are not the ones in the organization’s own account at the carrier', async () => {
    await buys(A);
    credentials.save(
      {
        orgId: ORG,
        vendor: 'twilio',
        accountSid: madeUp('account'),
        apiKeySid: madeUp('key'),
        apiKeySecret: madeUp('key-secret'),
        authToken: madeUp('token'),
      },
      { status: 'valid' },
    );
    expect((await api.call('POST', '/v1/numbers', 'buyer', { phone: B })).status).toBe(201);
    onFree();
    expect(await look()).toEqual({ warned: 1, released: 0 });
    expect(await numbers()).toEqual([
      [A, '2027-01-08'],
      [B, null],
    ]);
    expect(await orgsWithNumbers(api.services)).toEqual([ORG]);
  });

  it('page an operator when nobody can be told', async () => {
    await buys(A);
    people.setPeople(ORG, 'billing_managers', []);
    onFree();
    expect(await look()).toEqual({ warned: 1, released: 0 });
    expect(log.lines.filter((line) => line.alert === 'billing')).toHaveLength(1);
    expect(mailer.sent).toHaveLength(0);
  });

  it('are looked at once a day', () => {
    expect(jobs).toContain(releaseNumbersDueJob);
    expect(jobs).toContain(releaseNumbersJob);
    expect(releaseNumbersDueJob.schedules).toEqual([{ cron: '10 15 * * *', tz: 'UTC', data: {} }]);
  });
});
