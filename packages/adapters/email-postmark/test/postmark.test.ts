// The Postmark mailer against an HTTP-level fake of Postmark's Email API (test/fake-postmark.ts):
// mailerContract, the automatic switch through the contracts' FakeFailover, and what the suite doesn't
// cover. Tokens are made-up test values, built at run time.

import { BINDING_LOOKUP, BREAKER_RULE, type Mail, Secret, type VendorError } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeFailover, FakeMailer, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { type MailerDriver, mailerContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  createPostmarkMailer,
  type PostmarkMailerSettings,
  postmarkSettingsFromEnv,
  SENT_KEY_TTL_MS,
} from '../src/index.ts';
import { FakePostmark } from './fake-postmark.ts';

const TOKEN = ['test', 'postmark', 'server', 'token'].join('-');

/** A clock the test moves. */
class ManualClock {
  #ms = Date.UTC(2026, 0, 1);
  readonly now = (): Date => new Date(this.#ms);
  advance(ms: number): void {
    this.#ms += ms;
  }
}

function setup(overrides: Partial<PostmarkMailerSettings> = {}) {
  const clock = new ManualClock();
  const vendor = new FakePostmark({ token: TOKEN, senders: ['alerts@voice.example.com', 'hello@voice.example.com'] });
  const make = () =>
    createPostmarkMailer({
      serverToken: new Secret(TOKEN),
      from: 'DevResponse <alerts@voice.example.com>',
      baseUrl: 'https://api.postmarkapp.test/',
      fetch: vendor.fetch,
      timeoutMs: 200,
      now: clock.now,
      ...overrides,
    });
  return { clock, vendor, make };
}

const ALERT: Mail = { to: ['owner@example.com'], subject: 'Hello', text: 'Hi' };

mailerContract('postmark (HTTP fake)', {
  // Postmark has no idempotency keys: a repeated key is sent at most once per process only (QUESTIONS.md Q3).
  skip: ['idempotency-keys'],
  create: () => {
    const { vendor, make } = setup();
    const driver: MailerDriver = { sent: () => vendor.sent, failNext: (kind) => vendor.failNext(kind) };
    return { subject: make(), driver };
  },
});

describe('postmark mailer: automatic failover with the live mailer (7.1, 7.3)', () => {
  function pair(order: readonly string[]) {
    const { vendor, make, clock } = setup();
    const mailer = make();
    const partner = new FakeMailer({ id: 'ses' });
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', order)],
      adapters: { email: { postmark: () => mailer, ses: () => partner } },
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

  it('takes new mail when the live mailer keeps failing (the usual case: Postmark is the fallback)', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['ses', 'postmark']);
    partner.failAlways('unavailable');
    await failUntilOpen(() => undefined, run);
    expect(lookup.binding('email')).toMatchObject({ active: 'postmark', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    await run();
    expect(vendor.sent).toHaveLength(1);
  });

  it('moves new mail on when it is live and runs out of credits: quota counts toward the breaker (Q6, Q194)', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['postmark', 'ses']);
    await failUntilOpen(() => vendor.failNext('quota'), run);
    expect(lookup.binding('email')).toMatchObject({ active: 'ses', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    await run();
    expect(partner.sent).toHaveLength(1);
  });
});

describe('postmark mailer', () => {
  it('builds without its settings, so a role starts, and fails every call as auth naming them (QUESTIONS.md Q2)', async () => {
    const mailer = createPostmarkMailer(postmarkSettingsFromEnv({}));
    expect(mailer.id).toBe('postmark');
    for (const call of [() => mailer.check(), () => mailer.send(ALERT)]) {
      const failure = (await call().catch((error: unknown) => error)) as VendorError;
      expect(failure.kind).toBe('auth');
      expect(failure.message).toContain('POSTMARK_SERVER_TOKEN');
    }
    const tokenOnly = createPostmarkMailer(postmarkSettingsFromEnv({ POSTMARK_SERVER_TOKEN: TOKEN }));
    expect(((await tokenOnly.check().catch((error: unknown) => error)) as VendorError).message).toContain(
      'POSTMARK_FROM',
    );
  });

  it('reads its settings from the environment, with the outbound stream by default', () => {
    expect(postmarkSettingsFromEnv({}).messageStream).toBe('outbound');
    const settings = postmarkSettingsFromEnv({ POSTMARK_SERVER_TOKEN: TOKEN, POSTMARK_FROM: 'a@example.com' });
    expect(settings.serverToken?.reveal()).toBe(TOKEN);
    expect(settings.from).toBe('a@example.com');
  });

  it('sends the recipients as one list, the tag and the message stream', async () => {
    const { vendor, make } = setup();
    await make().send({ ...ALERT, to: ['a@example.com', 'b@example.com'], tag: 'credential.invalid' });
    expect(vendor.bodies.at(-1)).toMatchObject({
      To: 'a@example.com, b@example.com',
      Tag: 'credential.invalid',
      MessageStream: 'outbound',
    });
  });

  it('answers its MessageID as the receipt, and sends the sender, copies and threading headers (10.6)', async () => {
    const { vendor, make } = setup();
    const receipt = await make().send({
      ...ALERT,
      from: 'Maple Dental <hello@voice.example.com>',
      cc: ['c@example.com'],
      messageId: '<eml_1@voice.example.com>',
      inReplyTo: '<first@example.com>',
      references: ['<root@example.com>', '<first@example.com>'],
    });
    expect(receipt?.providerMessageId).toMatch(/^b7bc2f4a-/);
    expect(vendor.bodies.at(-1)).toMatchObject({
      From: 'Maple Dental <hello@voice.example.com>',
      Cc: 'c@example.com',
      Headers: [
        { Name: 'Message-ID', Value: '<eml_1@voice.example.com>' },
        { Name: 'In-Reply-To', Value: '<first@example.com>' },
        { Name: 'References', Value: '<root@example.com> <first@example.com>' },
      ],
    });
  });

  it('counts copies toward the 50 recipients', async () => {
    const { vendor, make } = setup();
    const cc = Array.from({ length: 50 }, (_, i) => `person${i}@example.com`);
    expect(
      await make()
        .send({ ...ALERT, cc })
        .catch((error: unknown) => (error as VendorError).kind),
    ).toBe('invalid_request');
    expect(vendor.requests).toEqual([]);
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
  });

  it('check reads the server and sends nothing (13.4)', async () => {
    const { vendor, make } = setup();
    await make().check();
    expect(vendor.requests).toEqual([{ method: 'GET', path: '/server' }]);
  });

  it('reads Postmark error codes whatever the status (Q6, Q194; QUESTIONS.md Q5)', async () => {
    for (const [status, code, kind] of [
      [401, 10, 'auth'],
      [422, 10, 'auth'],
      [422, 405, 'quota'],
      [422, 412, 'quota'],
      [422, 413, 'quota'],
      [422, 406, 'invalid_request'],
      [422, 300, 'invalid_request'],
      [429, 0, 'rate_limited'],
      [503, 100, 'unavailable'],
      [500, 101, 'unavailable'],
    ] as const) {
      const { make } = setup({
        fetch: async () => new Response(JSON.stringify({ ErrorCode: code, Message: 'x' }), { status }),
      });
      expect(
        await make()
          .send(ALERT)
          .catch((error: unknown) => (error as VendorError).kind),
      ).toBe(kind);
    }
  });

  it('never puts the token in an error message', async () => {
    const { make } = setup({
      fetch: async () => new Response(JSON.stringify({ ErrorCode: 10, Message: 'Bad token' }), { status: 401 }),
    });
    const failure = (await make()
      .check()
      .catch((error: unknown) => error)) as VendorError;
    expect(failure.message).not.toContain(TOKEN);
  });
});
