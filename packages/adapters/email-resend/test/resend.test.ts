// The Resend mailer against an HTTP-level fake of Resend's Email API (test/fake-resend.ts):
// mailerContract, the automatic switch through the contracts' FakeFailover, and what the suite doesn't
// cover. Keys are made-up test values, built at run time.

import { BINDING_LOOKUP, BREAKER_RULE, type Mail, Secret, type VendorError } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeFailover, FakeMailer, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { type MailerDriver, mailerContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createResendMailer, type ResendMailerSettings, resendSettingsFromEnv } from '../src/index.ts';
import { type FakeDomain, FakeResend } from './fake-resend.ts';

const KEY = ['made', 'up', 'resend', 'key'].join('-');
const VERIFIED: FakeDomain = { name: 'voice.example.com', status: 'verified' };

function setup(
  overrides: Partial<ResendMailerSettings> = {},
  account: { domains?: FakeDomain[]; access?: 'full' | 'sending' } = {},
) {
  const vendor = new FakeResend({ key: KEY, domains: [VERIFIED], ...account });
  const make = () =>
    createResendMailer({
      apiKey: new Secret(KEY),
      from: 'DevResponse <alerts@voice.example.com>',
      baseUrl: 'https://api.resend.test/',
      fetch: vendor.fetch,
      timeoutMs: 200,
      ...overrides,
    });
  return { vendor, make };
}

const ALERT: Mail = { to: ['owner@example.com'], subject: 'Hello', text: 'Hi' };

async function failureOf(call: Promise<unknown>): Promise<VendorError> {
  return (await call.then(
    () => new Error('it resolved'),
    (error: unknown) => error,
  )) as VendorError;
}

mailerContract('resend (HTTP fake)', {
  create: () => {
    const { vendor, make } = setup();
    const driver: MailerDriver = { sent: () => vendor.sent, failNext: (kind) => vendor.failNext(kind) };
    return { subject: make(), driver };
  },
});

describe('resend mailer: automatic failover to the next mailer (7.1, 7.3)', () => {
  it('hands new mail over when its quota is used up: quota counts toward the breaker (Q6, Q194)', async () => {
    let ms = Date.UTC(2026, 0, 1);
    const now = () => new Date(ms);
    const { vendor, make } = setup();
    const mailer = make();
    const partner = new FakeMailer({ id: 'ses' });
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', ['resend', 'ses'])],
      adapters: { email: { resend: () => mailer, ses: () => partner } },
      now,
    });
    const failover = new FakeFailover({ lookup, now });
    const run = () => failover.withFailover('email', (adapter) => adapter.send(ALERT));
    for (let i = 0; i < BREAKER_RULE.MIN_ATTEMPTS; i += 1) {
      vendor.failNext('quota');
      await run().catch(() => undefined);
    }
    expect(lookup.binding('email')).toMatchObject({ active: 'ses', switchedBy: 'auto' });
    ms += BINDING_LOOKUP.CACHE_TTL_MS;
    await run();
    expect(partner.sent).toHaveLength(1);
  });
});

describe('resend mailer', () => {
  it('builds without its settings, so a role starts, and fails every call as auth naming them (QUESTIONS.md Q2)', async () => {
    const mailer = createResendMailer(resendSettingsFromEnv({}));
    expect(mailer.id).toBe('resend');
    const keyOnly = createResendMailer(resendSettingsFromEnv({ RESEND_API_KEY: KEY }));
    for (const [one, name] of [
      [mailer, 'RESEND_API_KEY'],
      [keyOnly, 'RESEND_FROM'],
    ] as const) {
      for (const call of [one.check(), one.send(ALERT)]) {
        const failure = await failureOf(call);
        expect(failure.kind).toBe('auth');
        expect(failure.message).toContain(name);
      }
    }
  });

  it('reads its settings from the environment', () => {
    const settings = resendSettingsFromEnv({ RESEND_API_KEY: KEY, RESEND_FROM: 'a@example.com' });
    expect(settings.apiKey?.reveal()).toBe(KEY);
    expect(settings.from).toBe('a@example.com');
  });

  it('answers its id as the receipt, and sends the sender, copies, threading headers and tag (10.6)', async () => {
    const { vendor, make } = setup();
    const receipt = await make().send({
      ...ALERT,
      from: 'Maple Dental <hello@voice.example.com>',
      cc: ['c@example.com'],
      replyTo: 'desk@example.com',
      messageId: '<eml_1@voice.example.com>',
      inReplyTo: '<first@example.com>',
      references: ['<root@example.com>', '<first\r\n@example.com>'],
      tag: 'credential.invalid',
    });
    expect(receipt?.providerMessageId).toMatch(/^49a3999c-/);
    // Resend writes the Message-ID itself: `messageId` is not sent (QUESTIONS.md Q4).
    expect(vendor.bodies).toEqual([
      {
        from: 'Maple Dental <hello@voice.example.com>',
        to: ['owner@example.com'],
        cc: ['c@example.com'],
        subject: 'Hello',
        text: 'Hi',
        reply_to: 'desk@example.com',
        headers: { 'In-Reply-To': '<first@example.com>', References: '<root@example.com> <first@example.com>' },
        tags: [{ name: 'dr-tag', value: 'credential_invalid' }],
      },
    ]);
  });

  it('refuses no recipients, and more than 50 with the copies, before any request', async () => {
    const { vendor, make } = setup();
    const many = Array.from({ length: 50 }, (_, i) => `person${i}@example.com`);
    for (const mail of [
      { ...ALERT, to: [] },
      { ...ALERT, cc: many },
    ]) {
      expect((await failureOf(make().send(mail))).kind).toBe('invalid_request');
    }
    expect(vendor.requests).toEqual([]);
  });

  it('sends a repeated idempotency key once, from any process, with the first receipt (QUESTIONS.md Q3)', async () => {
    const { vendor, make } = setup();
    const mail = { ...ALERT, idempotencyKey: 'k1' };
    const first = await make().send(mail);
    expect(await make().send(mail)).toEqual(first);
    expect(await make().send({ ...mail, text: 'Changed' })).toBeUndefined();
    expect(vendor.sent).toHaveLength(1);
  });

  it('hashes an idempotency key Resend would refuse, so it still counts', async () => {
    const { vendor, make } = setup();
    for (const idempotencyKey of ['x'.repeat(257), 'clé 1']) {
      await make().send({ ...ALERT, idempotencyKey });
      await make().send({ ...ALERT, idempotencyKey });
      expect(vendor.requests.at(-1)?.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(vendor.sent).toHaveLength(2);
  });

  it("reports an organization's unverified sender as that mail's fault, and the deployment's as auth (QUESTIONS.md Q5)", async () => {
    const own = await failureOf(
      setup()
        .make()
        .send({ ...ALERT, from: 'hello@elsewhere.example.com' }),
    );
    expect(own.kind).toBe('invalid_request');
    const deployment = await failureOf(setup({ from: 'hello@elsewhere.example.com' }).make().send(ALERT));
    expect(deployment.kind).toBe('auth');
    // A refused key stays `auth`, whoever the sender is.
    const refused = setup({ apiKey: new Secret('other') }).make();
    expect((await failureOf(refused.send({ ...ALERT, from: 'hello@voice.example.com' }))).kind).toBe('auth');
  });

  it('check reads the domains and sends nothing (13.4)', async () => {
    const { vendor, make } = setup();
    await make().check();
    expect(vendor.requests).toEqual([{ method: 'GET', path: '/domains', idempotencyKey: null }]);
  });

  it('check passes a key that may only send, and refuses a wrong one (QUESTIONS.md Q6)', async () => {
    const { make } = setup({}, { access: 'sending' });
    await make().check();
    const wrong = setup({ apiKey: new Secret('other') }, { access: 'sending' });
    expect((await failureOf(wrong.make().check())).kind).toBe('auth');
  });

  it("check fails while the sender's domain can't send (QUESTIONS.md Q6)", async () => {
    for (const status of ['not_started', 'pending', 'failed']) {
      const failure = await failureOf(
        setup({}, { domains: [{ ...VERIFIED, status }] })
          .make()
          .check(),
      );
      expect(failure).toMatchObject({ kind: 'auth' });
      expect(failure.message).toContain('RESEND_FROM');
    }
    const { vendor, make } = setup({}, { domains: [] });
    expect((await failureOf(make().check())).message).toContain('RESEND_FROM');
    vendor.hasMore = true;
    await make().check();
    // Resend's own test sender is in no account's list.
    await setup({ from: 'Voice <onboarding@resend.dev>' }, { domains: [] }).make().check();
  });

  it('reads Resend error names whatever the status (Q6, Q194; QUESTIONS.md Q5)', async () => {
    for (const [status, name, message, kind] of [
      [401, 'missing_api_key', 'x', 'auth'],
      [400, 'validation_error', 'API key is invalid', 'auth'],
      [403, 'suspended_api_key', 'x', 'quota'],
      [429, 'daily_quota_exceeded', 'x', 'quota'],
      [429, 'monthly_quota_exceeded', 'x', 'quota'],
      [429, 'rate_limit_exceeded', 'x', 'rate_limited'],
      [409, 'concurrent_idempotent_requests', 'x', 'rate_limited'],
      [422, 'validation_error', 'Invalid `to` field.', 'invalid_request'],
      [500, 'application_error', 'x', 'unavailable'],
    ] as const) {
      const { make } = setup({
        fetch: async () => new Response(JSON.stringify({ statusCode: status, name, message }), { status }),
      });
      const failure = await failureOf(make().send(ALERT));
      expect(failure.kind).toBe(kind);
      expect(failure.message).toContain(name);
    }
  });

  it("never puts the key or Resend's words in an error message", async () => {
    const { make } = setup({
      fetch: async () =>
        new Response(JSON.stringify({ name: 'validation_error', message: `owner@example.com ${KEY}` }), {
          status: 422,
        }),
    });
    const failure = await failureOf(make().send(ALERT));
    expect(failure.message).not.toContain(KEY);
    expect(failure.message).not.toContain('owner@example.com');
  });
});
