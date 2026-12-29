// The SES mailer against an HTTP-level fake of the SES v2 API (test/fake-ses.ts), which checks the
// AWS signature of every request: mailerContract, the automatic switch through the contracts'
// FakeFailover, and what the suite doesn't cover. Keys are made-up test values, built at run time.

import { BINDING_LOOKUP, BREAKER_RULE, type Mail, Secret, type VendorError } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeFailover, FakeMailer, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { type MailerDriver, mailerContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createSesMailer, SENT_KEY_TTL_MS, type SesMailerSettings, sesSettingsFromEnv } from '../src/index.ts';
import { FakeSes } from './fake-ses.ts';

const REGION = 'ca-central-1';
const ACCESS_KEY_ID = ['AKIA', 'TEST', 'FAKE', 'SES', '0001'].join('');
const SECRET = ['test', 'ses', 'secret', 'made', 'up'].join('-');

/** A clock the test moves. */
class ManualClock {
  #ms = Date.UTC(2026, 0, 1);
  readonly now = (): Date => new Date(this.#ms);
  advance(ms: number): void {
    this.#ms += ms;
  }
}

function setup(overrides: Partial<SesMailerSettings> = {}) {
  const clock = new ManualClock();
  const vendor = new FakeSes({
    region: REGION,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET,
    identities: ['voice.example.com'],
    now: clock.now,
  });
  const make = (more: Partial<SesMailerSettings> = {}) =>
    createSesMailer({
      region: REGION,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: new Secret(SECRET),
      from: 'DevResponse <alerts@voice.example.com>',
      baseUrl: 'https://email.ca-central-1.amazonaws.test',
      fetch: vendor.fetch,
      timeoutMs: 200,
      now: clock.now,
      ...overrides,
      ...more,
    });
  return { clock, vendor, make };
}

const ALERT: Mail = { to: ['owner@example.com'], subject: 'Hello', text: 'Hi' };

mailerContract('ses (HTTP fake)', {
  // SES has no idempotency keys: a repeated key is sent at most once per process only (QUESTIONS.md Q3).
  skip: ['idempotency-keys'],
  create: () => {
    const { vendor, make } = setup();
    const driver: MailerDriver = { sent: () => vendor.sent, failNext: (kind) => vendor.failNext(kind) };
    return { subject: make(), driver };
  },
});

describe('ses mailer: automatic failover with the fallback (7.1, 7.3)', () => {
  function pair(order: readonly string[]) {
    const { vendor, make, clock } = setup();
    const mailer = make();
    const partner = new FakeMailer({ id: 'postmark' });
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', order)],
      adapters: { email: { ses: () => mailer, postmark: () => partner } },
      now: clock.now,
    });
    const failover = new FakeFailover({ lookup, now: clock.now });
    const run = () => failover.withFailover('email', (adapter) => adapter.send(ALERT));
    return { vendor, partner, clock, lookup, run };
  }

  async function failUntilOpen(fail: () => void, run: () => Promise<unknown>): Promise<void> {
    for (let i = 0; i < BREAKER_RULE.MIN_ATTEMPTS; i += 1) {
      fail();
      await run().catch(() => undefined);
    }
  }

  it('moves new mail to the fallback when SES keeps failing, and sends it there', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['ses', 'postmark']);
    await run();
    await failUntilOpen(() => vendor.failNext('unavailable'), run);
    expect(lookup.binding('email')).toMatchObject({ active: 'postmark', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    await run();
    expect(partner.sent).toHaveLength(1);
    expect(vendor.sent).toHaveLength(1);
  });

  it('takes new mail when it is the fallback and the live mailer keeps failing', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['postmark', 'ses']);
    partner.failAlways('unavailable');
    await failUntilOpen(() => undefined, run);
    expect(lookup.binding('email')).toMatchObject({ active: 'ses', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    await run();
    expect(vendor.sent).toHaveLength(1);
  });
});

describe('ses mailer', () => {
  it('builds without its settings, so a role starts, and fails every call as auth naming them (QUESTIONS.md Q2)', async () => {
    const mailer = createSesMailer(sesSettingsFromEnv({}));
    expect(mailer.id).toBe('ses');
    for (const call of [() => mailer.check(), () => mailer.send(ALERT)]) {
      const failure = (await call().catch((error: unknown) => error)) as VendorError;
      expect(failure.kind).toBe('auth');
      expect(failure.message).toContain('SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY are not set');
    }
    const keysOnly = createSesMailer(
      sesSettingsFromEnv({ SES_ACCESS_KEY_ID: ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY: SECRET }),
    );
    expect(((await keysOnly.check().catch((error: unknown) => error)) as VendorError).message).toContain('SES_FROM');
  });

  it('reads its settings from the environment, with ca-central-1 by default', () => {
    expect(sesSettingsFromEnv({}).region).toBe('ca-central-1');
    const settings = sesSettingsFromEnv({
      SES_REGION: 'us-east-1',
      SES_ACCESS_KEY_ID: ACCESS_KEY_ID,
      SES_SECRET_ACCESS_KEY: SECRET,
      SES_FROM: 'alerts@voice.example.com',
      SES_CONFIGURATION_SET: 'voice',
    });
    expect({ ...settings, secretAccessKey: settings.secretAccessKey?.reveal() }).toEqual({
      region: 'us-east-1',
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET,
      from: 'alerts@voice.example.com',
      configurationSet: 'voice',
    });
  });

  it('sends the tag exactly in a header and cleaned as an SES message tag, and the configuration set (QUESTIONS.md Q4)', async () => {
    const { vendor, make } = setup({ configurationSet: 'voice-events' });
    await make().send({ ...ALERT, tag: 'credential.invalid' });
    expect(vendor.bodies.at(-1)).toMatchObject({
      FromEmailAddress: 'DevResponse <alerts@voice.example.com>',
      EmailTags: [{ Name: 'dr-tag', Value: 'credential_invalid' }],
      ConfigurationSetName: 'voice-events',
    });
    expect(vendor.sent.at(-1)?.tag).toBe('credential.invalid');
  });

  it('answers its MessageId as the receipt, and sends the sender, copies and threading headers but no Message-ID (10.6)', async () => {
    const { vendor, make } = setup();
    const receipt = await make().send({
      ...ALERT,
      from: 'Maple Dental <hello@voice.example.com>',
      cc: ['c@example.com'],
      messageId: '<eml_1@voice.example.com>',
      inReplyTo: '<first@example.com>',
      references: ['<root@example.com>', '<first@example.com>'],
    });
    expect(receipt?.providerMessageId).toMatch(/^0100019a-fake-/);
    expect(vendor.bodies.at(-1)).toMatchObject({
      FromEmailAddress: 'Maple Dental <hello@voice.example.com>',
      Destination: { CcAddresses: ['c@example.com'] },
      Content: {
        Simple: {
          Headers: [
            { Name: 'In-Reply-To', Value: '<first@example.com>' },
            { Name: 'References', Value: '<root@example.com> <first@example.com>' },
          ],
        },
      },
    });
    expect(JSON.stringify(vendor.bodies.at(-1))).not.toContain('eml_1');
  });

  it('is refused as auth when its secret is wrong: the fake checks every signature', async () => {
    const { make } = setup({ secretAccessKey: new Secret(`${SECRET}-wrong`) });
    expect(
      await make()
        .send(ALERT)
        .catch((error: unknown) => (error as VendorError).kind),
    ).toBe('auth');
  });

  it('refuses more than 50 recipients before any request', async () => {
    const { vendor, make } = setup();
    const to = Array.from({ length: 51 }, (_, i) => `person${i}@example.com`);
    expect(
      await make()
        .send({ ...ALERT, to })
        .catch((error: unknown) => (error as VendorError).kind),
    ).toBe('invalid_request');
    expect(vendor.requests).toEqual([]);
  });

  it('sends a repeated idempotency key once per process, for a day (QUESTIONS.md Q3)', async () => {
    const { vendor, make, clock } = setup();
    const mailer = make();
    const mail = { ...ALERT, idempotencyKey: 'k1' };
    await Promise.all([mailer.send(mail), mailer.send(mail)]);
    await mailer.send(mail);
    expect(vendor.sent).toHaveLength(1);
    clock.advance(SENT_KEY_TTL_MS);
    await mailer.send(mail);
    expect(vendor.sent).toHaveLength(2);
    await make().send(mail);
    expect(vendor.sent).toHaveLength(3);
  });

  it('check reads the account and the sender identity, and sends nothing (13.4)', async () => {
    const { vendor, make } = setup();
    await make().check();
    expect(vendor.requests).toEqual([
      { method: 'GET', path: '/v2/email/account' },
      { method: 'GET', path: '/v2/email/identities/voice.example.com' },
    ]);
  });

  it('check fails as quota for a paused, shut down or spent account, and as auth for an unverified sender (QUESTIONS.md Q6)', async () => {
    const quota = { Max24HourSend: 200, MaxSendRate: 1, SentLast24Hours: 0 };
    for (const [account, kind] of [
      [{ SendingEnabled: false, EnforcementStatus: 'HEALTHY', SendQuota: quota }, 'quota'],
      [{ SendingEnabled: true, EnforcementStatus: 'SHUTDOWN', SendQuota: quota }, 'quota'],
      [{ SendingEnabled: true, EnforcementStatus: 'HEALTHY', SendQuota: { ...quota, SentLast24Hours: 200 } }, 'quota'],
    ] as const) {
      const { vendor, make } = setup();
      vendor.account = account;
      expect(
        await make()
          .check()
          .catch((error: unknown) => (error as VendorError).kind),
      ).toBe(kind);
    }
    const { make } = setup({ from: 'alerts@other.example.com' });
    const failure = (await make()
      .check()
      .catch((error: unknown) => error)) as VendorError;
    expect(failure.kind).toBe('auth');
    expect(failure.message).toContain('SES_FROM');
  });

  it('reads SES errors by their type and message (Q6, Q194; QUESTIONS.md Q5)', async () => {
    for (const [status, type, message, kind] of [
      [400, 'AccountSuspendedException', 'Account suspended.', 'quota'],
      [400, 'LimitExceededException', 'Daily message quota exceeded.', 'quota'],
      [429, 'TooManyRequestsException', 'Maximum sending rate exceeded.', 'rate_limited'],
      [400, 'MessageRejected', 'Email address is not verified.', 'invalid_request'],
      [403, 'AccessDeniedException', 'Not authorized.', 'auth'],
      [500, 'InternalFailure', 'Internal error.', 'unavailable'],
    ] as const) {
      const { make } = setup({
        fetch: async () =>
          new Response(JSON.stringify({ message }), {
            status,
            headers: { 'x-amzn-ErrorType': `${type}:http://internal` },
          }),
      });
      expect(
        await make()
          .send(ALERT)
          .catch((error: unknown) => (error as VendorError).kind),
      ).toBe(kind);
    }
  });

  it('never puts the secret in an error message', async () => {
    const { make } = setup({ secretAccessKey: new Secret(`${SECRET}-x`) });
    const failure = (await make()
      .send(ALERT)
      .catch((error: unknown) => error)) as VendorError;
    expect(failure.message).not.toContain(SECRET);
  });
});
