// One-time codes for a system outside Voice (src/code-messages.ts; contracts Q280): asking for one,
// sending it once, the call that says the code only after a key, what the person answered, and the
// one-time link that goes by email.

import type { Services } from '@devresponse/voice-api-kit';
import { CODE_MESSAGES, type OrgTransaction, VendorError, type VoicePermission } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeCarrier,
  FakeConsentService,
  FakeCredentialResolver,
  FakeEmailService,
  FakeKeyWrapper,
  FakeSmsService,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { emit, inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { PostgresCodeMessageService, purgeCodeMessages, spokenLines } from '../src/code-messages.ts';
import { consumers } from '../src/consumers.ts';
import { scoped } from '../src/db.ts';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
import { ensureOrg, type Harness, harness, memoryLogger } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_codes_a';
const OTHER = 'org_codes_b';
const EDGE = 'https://edge.example.test';
const FROM = '+15145550161';
const SHOP = '+15125550111';
const CODE = '407312';
const TEXT = `AlloPages: Ann S. asked to manage Joe's Cafe. Code ${CODE}. Not you? Reply NO.`;
const CALL = "This is AlloPages. Ann S. asked to manage the page of Joe's Cafe.";

let h: Harness;
let services: Services;
let service: PostgresCodeMessageService;
let carrier: FakeCarrier;
let sms: FakeSmsService;
let email: FakeEmailService;
let consent: FakeConsentService;
let lines: Array<Record<string, unknown>>;
let api: TestApi;
let queued: Array<{ job: string; orgId: string; messageId: string }>;
let n = 0;

beforeEach(async () => {
  await database.ready();
  await ensureOrg(database, ORG);
  await ensureOrg(database, OTHER);
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'calls', (db) => db.deleteFrom('calls.code_messages').execute());
    await inModule(tx, 'core', (db) =>
      db.deleteFrom('core.phone_numbers').where('org_id', 'in', [ORG, OTHER]).execute(),
    );
  });
  await withOrg(database.db, ORG, (tx) =>
    inModule(tx, 'core', (db) =>
      db
        .insertInto('core.phone_numbers')
        .values({
          id: 'num_codes_a',
          org_id: ORG,
          e164: FROM,
          carrier: 'twilio',
          carrier_number_id: 'PN_codes_a',
          credential_id: 'env:twilio',
        })
        .execute(),
    ),
  );
  const log = memoryLogger();
  lines = log.lines;
  h = harness({ logger: log.logger });
  const credentials = new FakeCredentialResolver({ now: h.clock.now });
  carrier = new FakeCarrier({ carrier: 'twilio', credentials, now: h.clock.now });
  await carrier.holdNumber(FROM);
  sms = new FakeSmsService();
  email = new FakeEmailService();
  consent = new FakeConsentService({ now: h.clock.now });
  queued = [];
  services = {
    ...servicesFor(database, h, {
      send: async (definition, data) => {
        queued.push({ job: definition.name, ...(data as { orgId: string; messageId: string }) });
        return 'job_1';
      },
      domains: {
        // On a managed plan: one-time codes are by agreement only.
        limits: new FakeBillingLimits({ now: h.clock.now, unseeded: { state: 'managed' } }),
        credentials,
        sms,
        email,
        consent,
        keys: new FakeKeyWrapper(),
      },
    }),
    adapters: new FakeAdapterLookup({
      bindings: [fakeBinding('carrier', ['twilio'])],
      adapters: { carrier: { twilio: (bind) => carrier.bound(bind) } },
      now: h.clock.now,
    }),
    logger: log.logger,
  };
  service = new PostgresCodeMessageService(services, { publicOrigin: `${EDGE}/` });
  services.domains.codeMessages = service;
  const as = (orgId: string, ...keys: VoicePermission[]) => caller(keys, orgId, h.clock.now());
  api = testApi(services, {
    owner: as(ORG, 'voice.outbound.manage'),
    reader: as(ORG, 'voice.calls.read'),
    other: as(OTHER, 'voice.outbound.manage'),
    operator: as(OPERATOR, 'voice.ops.manage', 'voice.ops.read'),
  });
});

function body(over: Record<string, unknown> = {}) {
  n += 1;
  return { reference: `ref-${n}`, channel: 'text', to: SHOP, code: CODE, text: TEXT, ...over };
}

async function ask(over: Record<string, unknown> = {}): Promise<string> {
  const res = await api.call('POST', '/v1/code-messages', 'owner', body(over));
  expect(res.status).toBe(202);
  return res.body.id;
}

async function deliverAll(): Promise<void> {
  for (const job of queued.splice(0)) await service.deliver(job.orgId, job.messageId);
}

async function read(id: string) {
  return (await api.call('GET', `/v1/code-messages/${id}`, 'owner')).body;
}

function row(id: string) {
  return withOrg(database.db, ORG, (tx) =>
    scoped(tx, (db) => db.selectFrom('calls.code_messages').selectAll().where('id', '=', id).executeTakeFirstOrThrow()),
  );
}

/** Asks for a call and places it; answers the message's ID and the carrier's call. */
async function placed(over: Record<string, unknown> = {}) {
  const id = await ask({ channel: 'call', text: CALL, ...over });
  await deliverAll();
  const call = carrier.codeCalls().at(-1);
  if (call === undefined) throw new Error('no call was placed');
  return { id, call };
}

type Signed = Awaited<ReturnType<FakeCarrier['signedCodeKey']>>;

/** What call setup does with a code call's webhook. */
async function webhook(request: Signed) {
  const hook = await carrier.verifyWebhook(request, 'rt_env_twilio');
  if (hook === null) throw new Error('the signature should hold');
  const { event } = await carrier.handleWebhook(hook);
  if (event?.type !== 'code.key' && event?.type !== 'call.status') throw new Error('not a code call event');
  const answer = await service.carrierEvent({ carrier: 'twilio', hook, event });
  return answer === null ? null : carrier.afterCodeKey(answer);
}

const press = async (carrierCallId: string, key: string) =>
  webhook(await carrier.signedCodeKey({ carrierCallId, key }));
const over = async (carrierCallId: string, status: 'completed' | 'busy' | 'no_answer' | 'failed') =>
  webhook(await carrier.signedCallStatus({ carrierCallId, status }));

describe('POST /v1/code-messages', () => {
  it('queues one message, and answers it again for the same reference', async () => {
    const asked = body();
    const first = await api.call('POST', '/v1/code-messages', 'owner', asked);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({
      id: first.body.id,
      reference: asked.reference,
      channel: 'text',
      to: SHOP,
      status: 'queued',
      reason: null,
      reply: null,
      replied_at: null,
      expires_at: new Date(h.clock.now().getTime() + 600_000).toISOString(),
      created_at: h.clock.now().toISOString(),
      updated_at: first.body.updated_at,
    });
    const again = await api.call('POST', '/v1/code-messages', 'owner', asked);
    expect(again.body.id).toBe(first.body.id);
    expect(queued).toEqual([{ job: 'calls.code_message_send', orgId: ORG, messageId: first.body.id }]);
    const elsewhere = await api.call('POST', '/v1/code-messages', 'owner', { ...asked, to: '+15125550112' });
    expect(elsewhere.status).toBe(409);
  });

  it('refuses a text without its code and a call whose words give it away', async () => {
    for (const bad of [
      { text: 'AlloPages: no code here.' },
      { channel: 'call', text: `The code is ${CODE}.` },
      { channel: 'call', text: `The code is ${[...CODE].join(' ')}.` },
      { code: '12a4' },
      { expires_in: 5 },
      { to: '5125550111' },
      { to: 'joe@cafe.example.test' },
      { code: undefined },
      { subject: 'A text has none' },
      { text: `${CODE} ${'long '.repeat(100)}` },
      { expires_in: 3_601 },
    ]) {
      expect((await api.call('POST', '/v1/code-messages', 'owner', body(bad))).status).toBe(422);
    }
    expect(queued).toEqual([]);
  });

  it('refuses numbers that may not be reached, with the reason', async () => {
    const refuse = async (to: string) => {
      const res = await api.call('POST', '/v1/code-messages', 'owner', body({ to }));
      return [res.status, res.body.code, res.body.reason];
    };
    expect(await refuse('+442079460000')).toEqual([422, 'not_callable', 'not_nanp']);
    expect(await refuse('+19005550111')).toEqual([422, 'not_callable', 'restricted_number']);
    await withOrg(database.db, ORG, (tx) =>
      consent.addDoNotCall(tx, { phone: SHOP, source: { kind: 'api', ref: 'test' } }),
    );
    expect(await refuse(SHOP)).toEqual([422, 'not_callable', 'do_not_call']);
    await withOrg(database.db, ORG, (tx) => optOut(tx, '+15125550113'));
    expect(await refuse('+15125550113')).toEqual([422, 'not_callable', 'opted_out']);
  });

  it('allows 5 messages to a number in 24 hours', async () => {
    for (let i = 0; i < 5; i += 1) await ask();
    expect((await api.call('POST', '/v1/code-messages', 'owner', body())).status).toBe(429);
    await ask({ to: '+15125550112' });
    h.clock.advance(24 * 3_600_000 + 1);
    await ask();
  });

  it('needs voice.outbound.manage, keeps organizations apart, and lets an operator only read', async () => {
    const id = await ask();
    expect((await api.call('POST', '/v1/code-messages', 'reader', body())).status).toBe(403);
    expect((await api.call('GET', `/v1/code-messages/${id}`, 'reader')).status).toBe(403);
    expect((await api.call('GET', `/v1/code-messages/${id}`, 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/code-messages', 'other')).body.items).toEqual([]);
    const actAs = { 'DR-Act-As': ORG };
    expect((await api.call('GET', `/v1/code-messages/${id}`, 'operator', undefined, actAs)).status).toBe(200);
    expect((await api.call('POST', '/v1/code-messages', 'operator', body(), actAs)).status).toBe(403);
  });

  it('keeps the words and the code only sealed', async () => {
    const id = await ask();
    const kept = await row(id);
    expect(Buffer.from(kept.sealed ?? []).toString('latin1')).not.toContain(CODE);
    expect(JSON.stringify({ ...kept, sealed: null })).not.toContain(CODE);
  });
});

describe('GET /v1/code-messages', () => {
  it('lists the longest unchanged first, by pages, from a time on', async () => {
    const ids = [await ask(), await ask(), await ask()];
    await service.deliver(ORG, ids[0] as string);
    const first = await api.call('GET', '/v1/code-messages?limit=2', 'owner');
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual([ids[1], ids[2]]);
    const next = await api.call('GET', `/v1/code-messages?limit=2&cursor=${first.body.next_cursor}`, 'owner');
    expect(next.body.items.map((item: { id: string }) => item.id)).toEqual([ids[0]]);
    expect(next.body.next_cursor).toBeNull();
    const since = encodeURIComponent(next.body.items[0].updated_at);
    const later = await api.call('GET', `/v1/code-messages?updated_since=${since}`, 'owner');
    expect(later.body.items.at(-1).id).toBe(ids[0]);
    expect((await api.call('GET', '/v1/code-messages?cursor=bm8', 'owner')).status).toBe(422);
  });
});

describe('a text', () => {
  it('goes once through the sms module as a verification text, and its words go', async () => {
    const id = await ask();
    await service.deliver(ORG, id);
    await service.deliver(ORG, id);
    expect(sms.sent(ORG)).toHaveLength(1);
    expect(sms.sent(ORG)[0]).toMatchObject({ to: SHOP, body: TEXT, kind: 'verification' });
    expect(await read(id)).toMatchObject({ status: 'sent', reason: null });
    expect((await row(id)).sealed).toBeNull();
  });

  it('fails with the reason of the sms module, and is not tried again', async () => {
    sms.failSends(ORG, 'no_sender');
    const id = await ask();
    await deliverAll();
    expect(await read(id)).toMatchObject({ status: 'failed', reason: 'no_sender' });
    expect((await row(id)).sealed).toBeNull();
  });

  it('is never sent after its time, nor when an earlier run died while sending it', async () => {
    const late = await ask({ expires_in: 60 });
    const died = await ask();
    h.clock.advance(61_000);
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db.updateTable('calls.code_messages').set({ status: 'sending' }).where('id', '=', died).execute(),
      ),
    );
    await deliverAll();
    expect(await read(late)).toMatchObject({ status: 'failed', reason: 'expired' });
    expect(await read(died)).toMatchObject({ status: 'failed', reason: 'unknown_outcome' });
    expect(sms.sent()).toEqual([]);
  });

  it('follows its status, and takes NO and STOP as answers', async () => {
    const id = await ask();
    await deliverAll();
    const text = (await row(id)).sms_message_id as string;
    await smsEvent('sms.message.updated.v1', { message_id: text, status: 'delivered', from: FROM });
    expect(await read(id)).toMatchObject({ status: 'delivered', reply: null });
    await smsEvent('sms.message.received.v1', { message_id: 'sms_in_1', from: SHOP, preview: 'Who is this?' });
    await smsEvent('sms.message.received.v1', { message_id: 'sms_in_2', from: '+15125550199', preview: 'NO' });
    expect(await read(id)).toMatchObject({ reply: null });
    await smsEvent('sms.message.received.v1', { message_id: 'sms_in_3', from: SHOP, preview: ' no. ' });
    expect(await read(id)).toMatchObject({ reply: 'no', replied_at: h.clock.now().toISOString() });
    await withOrg(database.db, ORG, (tx) => optOut(tx, SHOP));
    await smsEvent('sms.message.received.v1', { message_id: 'sms_in_4', from: SHOP, preview: 'STOP' });
    expect(await read(id)).toMatchObject({ reply: 'stop' });
  });

  it('fails when the carrier could not deliver it', async () => {
    const id = await ask();
    await deliverAll();
    const text = (await row(id)).sms_message_id as string;
    await smsEvent('sms.message.updated.v1', { message_id: text, status: 'undelivered', from: FROM });
    expect(await read(id)).toMatchObject({ status: 'failed', reason: 'undelivered' });
  });
});

describe('an email', () => {
  const LINK = 'https://allopages.example.test/claim/message/tok-1';
  const MAIL = {
    channel: 'email',
    to: ' Joe@Cafe.example.test ',
    code: undefined,
    subject: "Does Ann S. run Joe's Cafe?",
    text: `Open this link to say yes or no:\n${LINK}\n\n${'Never forward this email. '.repeat(20)}`,
    expires_in: 86_400,
  };

  it('goes once through the email module, which keeps nothing of it, and its words go', async () => {
    const id = await ask(MAIL);
    expect(queued).toEqual([{ job: 'calls.code_message_email', orgId: ORG, messageId: id }]);
    expect(Buffer.from((await row(id)).sealed ?? []).toString('latin1')).not.toContain('tok-1');
    await deliverAll();
    await service.deliver(ORG, id);
    expect(email.unrecorded).toEqual([
      {
        orgId: ORG,
        to: 'joe@cafe.example.test',
        subject: MAIL.subject,
        text: MAIL.text,
        tag: 'code_message',
        idempotencyKey: `calls.code_message_email:${id}`,
      },
    ]);
    expect(email.sent).toEqual([]);
    expect(await read(id)).toMatchObject({
      channel: 'email',
      to: 'joe@cafe.example.test',
      status: 'sent',
      reason: null,
      expires_at: new Date(h.clock.now().getTime() + 86_400_000).toISOString(),
    });
    expect((await row(id)).sealed).toBeNull();
    expect(JSON.stringify(lines)).not.toMatch(/tok-1|cafe/i);
  });

  it('is refused without a subject or an address, and with a code', async () => {
    for (const bad of [
      { subject: undefined },
      { subject: ' ' },
      { to: SHOP },
      { to: 'joe@cafe.example.test, ann@example.test' },
      { code: CODE },
      { expires_in: CODE_MESSAGES.EMAIL_EXPIRES_MAX_SECONDS + 1 },
      { text: 'x'.repeat(CODE_MESSAGES.EMAIL_MAX_TEXT_CHARS + 1) },
    ]) {
      expect((await api.call('POST', '/v1/code-messages', 'owner', body({ ...MAIL, ...bad }))).status).toBe(422);
    }
    expect(queued).toEqual([]);
  });

  it('answers the same reference again, and refuses it for another address', async () => {
    const asked = body(MAIL);
    const first = await api.call('POST', '/v1/code-messages', 'owner', asked);
    expect((await api.call('POST', '/v1/code-messages', 'owner', asked)).body.id).toBe(first.body.id);
    const other = { ...asked, to: 'ann@cafe.example.test' };
    expect((await api.call('POST', '/v1/code-messages', 'owner', other)).status).toBe(409);
    expect(queued).toHaveLength(1);
  });

  it('is tried again while the provider is away, and fails after the last try or its time', async () => {
    const away = () => new VendorError({ kind: 'unavailable', adapter: 'ses', message: 'away' });
    const id = await ask(MAIL);
    email.planUnrecorded(away());
    await expect(service.deliver(ORG, id)).rejects.toThrow('away');
    expect(await read(id)).toMatchObject({ status: 'sending' });
    await service.deliver(ORG, id);
    expect(await read(id)).toMatchObject({ status: 'sent' });

    const lost = await ask(MAIL);
    email.planUnrecorded(away());
    await service.deliver(ORG, lost, { lastAttempt: true });
    expect(await read(lost)).toMatchObject({ status: 'failed', reason: 'carrier_error' });

    const late = await ask({ ...MAIL, expires_in: 60 });
    email.planUnrecorded(away());
    await expect(service.deliver(ORG, late)).rejects.toThrow('away');
    h.clock.advance(61_000);
    await service.deliver(ORG, late);
    expect(await read(late)).toMatchObject({ status: 'failed', reason: 'expired' });
    expect(email.unrecorded).toHaveLength(1);
  });

  it('fails at once with the reason of the email module', async () => {
    for (const [given, reason] of [
      ['no_sender', 'no_sender'],
      ['suppressed', 'suppressed'],
      ['refused', 'carrier_error'],
    ] as const) {
      email.planUnrecorded({ status: 'failed', reason: given });
      const id = await ask(MAIL);
      await service.deliver(ORG, id);
      expect(await read(id)).toMatchObject({ status: 'failed', reason });
      expect((await row(id)).sealed).toBeNull();
    }
  });

  it('allows 10 to an address in 24 hours, apart from texts and calls', async () => {
    for (let i = 0; i < CODE_MESSAGES.PER_NUMBER_PER_DAY; i += 1) await ask();
    for (let i = 0; i < CODE_MESSAGES.EMAILS_PER_ADDRESS_PER_DAY; i += 1) await ask(MAIL);
    expect((await api.call('POST', '/v1/code-messages', 'owner', body(MAIL))).status).toBe(429);
    await ask({ ...MAIL, to: 'ann@cafe.example.test' });
  });
});

describe('a call', () => {
  it('says who calls and asks for a key, with the code nowhere in the request', async () => {
    const { id, call } = await placed();
    expect(call).toMatchObject({
      from: FROM,
      to: SHOP,
      prompt: [
        { text: CALL, language: 'en' },
        { text: 'Press 1 to hear the code. If this is not for you, press 9.', language: 'en' },
      ],
      keyUrl: `${EDGE}/hooks/twilio/rt_env_twilio/code-key?code=${id}`,
      statusUrl: `${EDGE}/hooks/twilio/rt_env_twilio/call-status?code=${id}`,
    });
    expect(JSON.stringify(call)).not.toContain(CODE);
    expect(await read(id)).toMatchObject({ status: 'sent' });
  });

  it('says the code after 1, digit by digit, and forgets it once the call is over', async () => {
    const { id, call } = await placed();
    const said = await press(call.carrierCallId, '1');
    expect(said?.keyUrl).toBeNull();
    expect(said?.lines[0]?.text).toBe('The code is 4, 0, 7, 3, 1, 2. Again, the code is 4, 0, 7, 3, 1, 2.');
    expect(await press(call.carrierCallId, '1')).toEqual(said);
    expect(await over(call.carrierCallId, 'completed')).toBeNull();
    expect(await read(id)).toMatchObject({ status: 'delivered', reason: null });
    expect((await row(id)).sealed).toBeNull();
    expect((await press(call.carrierCallId, '1'))?.lines[0]?.text).toContain('no longer works');
  });

  it('takes 9 as "not me" and never says the code after it', async () => {
    const { id, call } = await placed();
    expect((await press(call.carrierCallId, '9'))?.lines[0]?.text).toContain('did not give out the code');
    expect(JSON.stringify(await press(call.carrierCallId, '1'))).not.toContain('4, 0, 7');
    await over(call.carrierCallId, 'completed');
    expect(await read(id)).toMatchObject({ status: 'failed', reason: 'refused', reply: 'no' });
  });

  it('asks again after any other key', async () => {
    const { call } = await placed();
    expect(await press(call.carrierCallId, '5')).toEqual({ lines: call.prompt, keyUrl: call.keyUrl });
  });

  it('fails when nobody asked for the code, as a voicemail does, or nobody answered', async () => {
    for (const [status, reason] of [
      ['completed', 'not_heard'],
      ['busy', 'busy'],
      ['no_answer', 'no_answer'],
      ['failed', 'call_failed'],
    ] as const) {
      const { id, call } = await placed();
      await over(call.carrierCallId, status);
      expect(await read(id)).toMatchObject({ status: 'failed', reason, reply: null });
      expect((await row(id)).sealed).toBeNull();
    }
  });

  it('does not say a code whose time is over', async () => {
    const { call } = await placed({ expires_in: 60 });
    h.clock.advance(61_000);
    expect((await press(call.carrierCallId, '1'))?.lines[0]?.text).toContain('no longer works');
  });

  it('speaks French', async () => {
    const { call } = await placed({ language: 'fr', text: 'Ici AlloPages. Ann S. veut gérer la page de Pain & Cie.' });
    expect(call.prompt[0]).toEqual({
      text: 'Ici AlloPages. Ann S. veut gérer la page de Pain et Cie.',
      language: 'fr',
    });
    expect((await press(call.carrierCallId, '1'))?.lines[0]?.text).toContain('Le code est 4, 0, 7, 3, 1, 2.');
  });

  it("drops a webhook for another call, or signed by another organization's account", async () => {
    const { id, call } = await placed();
    const { call: second } = await placed();
    const request = await carrier.signedCodeKey({ carrierCallId: second.carrierCallId, key: '1' });
    const hook = await carrier.verifyWebhook(request, 'rt_env_twilio');
    if (hook === null) throw new Error('the signature should hold');
    const event = { type: 'code.key', carrierCallId: second.carrierCallId, key: '1' } as const;
    const input = { carrier: 'twilio', event } as const;
    expect(await service.carrierEvent({ ...input, hook: { ...hook, query: { code: id } } })).toBeNull();
    const own = { ...hook.credential, id: 'cred_someone_else' };
    const forged = { ...hook, credential: own, query: { code: id } };
    const same = { ...input, event: { ...event, carrierCallId: call.carrierCallId } };
    expect(await service.carrierEvent({ ...same, hook: forged })).toBeNull();
    expect(await read(id)).toMatchObject({ status: 'sent' });
    expect(lines.filter((line) => line.msg === 'code_message.webhook_not_ours')).toHaveLength(2);
  });

  it('fails without a number, a public address or a willing carrier, and rings once at most', async () => {
    const nowhere = new PostgresCodeMessageService(services, { publicOrigin: null });
    const id = await ask({ channel: 'call', text: CALL });
    carrier.failNext('placeCodeCall', 'unavailable');
    await service.deliver(ORG, id);
    await service.deliver(ORG, id);
    expect(await read(id)).toMatchObject({ status: 'failed', reason: 'carrier_error' });
    expect(carrier.codeCalls()).toEqual([]);
    const second = await ask({ channel: 'call', text: CALL });
    await nowhere.deliver(ORG, second);
    expect(await read(second)).toMatchObject({ status: 'failed', reason: 'carrier_unavailable' });
    await withOrg(database.db, ORG, (tx) =>
      inModule(tx, 'core', (db) => db.updateTable('core.phone_numbers').set({ released_at: new Date() }).execute()),
    );
    const third = await ask({ channel: 'call', text: CALL });
    await service.deliver(ORG, third);
    expect(await read(third)).toMatchObject({ status: 'failed', reason: 'no_sender' });
  });
});

it('logs no number, no words and no code', async () => {
  await ask();
  const { call } = await placed();
  await press(call.carrierCallId, '1');
  const logged = JSON.stringify(lines);
  expect(lines.length).toBeGreaterThan(0);
  for (const secret of [CODE, SHOP, FROM, 'Ann S.', '4, 0, 7']) expect(logged).not.toContain(secret);
});

it('purges messages after 30 days, and dead sealed words after a day', async () => {
  const old = await ask();
  h.clock.advance(2 * 86_400_000);
  await purgeCodeMessages(services);
  expect((await row(old)).sealed).toBeNull();
  h.clock.advance(29 * 86_400_000);
  const fresh = await ask();
  await purgeCodeMessages(services);
  expect((await api.call('GET', `/v1/code-messages/${old}`, 'owner')).status).toBe(404);
  expect((await row(fresh)).sealed).not.toBeNull();
});

it('cuts long words into lines a carrier may say, without markup', () => {
  const said = spokenLines(`<Dial>+1</Dial> "Joe" & Sons ${'word '.repeat(80)}`, 'en');
  expect(said.length).toBeGreaterThan(1);
  expect(said[0]?.text.startsWith('Dial 1 Dial Joe and Sons word')).toBe(true);
  expect(said.every((line) => line.text.length <= 200)).toBe(true);
});

/** An opt-out from texts, as the sms module records it. */
async function optOut(tx: OrgTransaction, phone: string): Promise<void> {
  await consent.record(tx, {
    phone,
    channel: 'sms',
    purpose: 'any',
    status: 'withdrawn',
    source: { kind: 'message', ref: 'SM1' },
    wording: 'STOP',
    at: h.clock.now(),
  });
}

/** One of the sms module's events, relayed to this package's consumers. */
async function smsEvent(type: string, payload: { message_id: string; from: string; [key: string]: unknown }) {
  await withOrg(database.db, ORG, (tx) =>
    inModule(tx, 'sms', () =>
      emit(tx, {
        type,
        aggregateType: 'sms_message',
        aggregateId: payload.message_id,
        aggregateVersion: 1,
        payload: { status: 'received', preview: '', occurred_at: h.clock.now().toISOString(), ...payload },
      }),
    ),
  );
  await untilRelayable(database);
  const job: JobContext<unknown> = {
    id: 'job_1',
    name: 'events.relay',
    data: {},
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger: services.logger,
    db: database.db,
    send: sendNothing(),
    services,
  };
  const result = await relayOnce({ db: database.db, consumers, job, failures: new Map(), modules: ['sms'] });
  expect(result.held).toEqual([]);
}
