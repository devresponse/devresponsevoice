// Texts out (src/service.ts, src/deliver.ts, src/sender.ts): `send` keeps a queued row in the caller's
// transaction and sends the `sms.send` job with it; the job sends through the carrier and account that
// hold the organization's number and sets the text sent or failed. A verification code goes at once,
// in the caller's transaction, and is kept with its digits masked.

import { SMS_CLAIM_CODE_SOURCE } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { estimateSegments } from '../src/credits.ts';
import { deliverQueued, SEND_RETRY, sendJob } from '../src/deliver.ts';
import { maskCode, SMS_EVENTS } from '../src/events.ts';
import { SMS_MAX_BODY_CHARS } from '../src/service.ts';
import {
  addContact,
  asCore,
  asSms,
  clearSms,
  holdNumbers,
  inOrg,
  messages,
  moveToOwnTelnyx,
  NUMBER_A,
  NUMBER_B,
  NUMBER_ID,
  ORG_A,
  ORG_B,
  ORIGIN,
  OTHER,
  outbox,
  seedOrgs,
  threads,
  type World,
  world,
} from './helpers.ts';

const database = useTestDatabase();
let w: World;
let n = 0;

beforeAll(async () => {
  await database.ready();
  await seedOrgs(database);
});

beforeEach(async () => {
  await clearSms(database);
  w = world(database);
  await holdNumbers(w);
  n += 1;
});

const counters = (orgId: string) => inOrg(database, orgId, (tx) => w.limits.counters(tx));
const statusUrlOf = (carrier: string, token: string, from: string) =>
  `${ORIGIN}/hooks/${carrier}/${token}/sms?number=${encodeURIComponent(from)}`;

async function queue(orgId = ORG_A, body = 'See you tomorrow at 10.') {
  const result = await inOrg(database, orgId, (tx) =>
    w.sms.send(tx, { to: OTHER as never, body, kind: 'notice', sentBy: { kind: 'staff', id: 'usr_1' } }),
  );
  if (result.status !== 'queued') throw new Error(JSON.stringify(result));
  return result.messageId;
}

const run = (orgId: string, messageId: string, lastAttempt = false) =>
  deliverQueued(w.deps, { orgId, messageId, lastAttempt });

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'none';
  } catch (error) {
    return (error as Error).message;
  }
}

describe('send', () => {
  it("keeps a queued text in the caller's transaction and sends the job with it", async () => {
    await addContact(database, ORG_A, `con_s${n}`, [OTHER]);
    const id = await queue();
    expect(w.jobs).toEqual([{ name: 'sms.send', data: { orgId: ORG_A, messageId: id }, inTx: true }]);
    const [row] = await messages(database);
    expect(row).toMatchObject({
      id,
      org_id: ORG_A,
      direction: 'outbound',
      status: 'queued',
      purpose: 'notice',
      carrier: 'twilio',
      credential_id: 'env:twilio',
      sent_by_kind: 'staff',
      sent_by_id: 'usr_1',
      body: 'See you tomorrow at 10.',
    });
    expect((await threads(database))[0]).toMatchObject({ phone_number_id: NUMBER_ID(ORG_A), contact_id: `con_s${n}` });
    const events = await outbox(database);
    expect(events.map((event) => event.type)).toEqual([SMS_EVENTS.threadUpdated, SMS_EVENTS.messageQueued]);
    expect(events[1]?.payload).toMatchObject({
      message_id: id,
      direction: 'outgoing',
      from: NUMBER_A,
      to: OTHER,
      status: 'queued',
      purpose: 'notice',
      sent_by: { kind: 'staff', id: 'usr_1' },
      contact_id: `con_s${n}`,
    });
    // Nothing went to the carrier yet.
    expect(w.twilio.outbox()).toEqual([]);
  });

  it('keeps nothing, and sends no job, when the caller rolls back', async () => {
    await refusal(
      withOrg(database.db, ORG_A, async (tx) => {
        await w.sms.send(tx, { to: OTHER as never, body: 'Hello', kind: 'notice' });
        throw new Error('the caller changed its mind');
      }),
    );
    expect(await messages(database)).toEqual([]);
    expect(await outbox(database)).toEqual([]);
  });

  it('links the contact the caller names, and keeps where the text came from', async () => {
    await addContact(database, ORG_A, `con_named${n}`, []);
    await inOrg(database, ORG_A, (tx) =>
      w.sms.send(tx, {
        to: OTHER as never,
        body: 'Hello',
        kind: 'notice',
        contactId: `con_named${n}`,
        source: { module: 'appointments', id: 'apt_1' },
      }),
    );
    expect((await threads(database))[0]?.contact_id).toBe(`con_named${n}`);
    expect((await messages(database))[0]).toMatchObject({
      source_module: 'appointments',
      source_id: 'apt_1',
      sent_by_kind: 'system',
    });
  });

  it('answers no_sender, keeping nothing, for an organization with no number', async () => {
    await asCore(database, ORG_A, (db) =>
      db
        .updateTable('core.phone_numbers')
        .set({ released_at: new Date() })
        .where('id', '=', NUMBER_ID(ORG_A))
        .execute(),
    );
    const result = await inOrg(database, ORG_A, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body: 'Hi', kind: 'notice' }),
    );
    expect(result).toEqual({ status: 'failed', messageId: null, reason: 'no_sender' });
    expect(await messages(database)).toEqual([]);
    expect(await inOrg(database, ORG_A, (tx) => w.sms.canSend(tx, {}))).toEqual({ ok: false, reason: 'no_sender' });
  });

  it('refuses a bad number, an empty or too long body, or an unknown kind', async () => {
    const bad = [
      { to: '5145550140', body: 'Hi', kind: 'notice' },
      { to: OTHER, from: 'ACME', body: 'Hi', kind: 'notice' },
      { to: OTHER, body: '  ', kind: 'notice' },
      { to: OTHER, body: 'x'.repeat(SMS_MAX_BODY_CHARS + 1), kind: 'notice' },
      { to: OTHER, body: 'Hi', kind: 'marketing' },
    ];
    for (const input of bad) {
      expect(await refusal(inOrg(database, ORG_A, (tx) => w.sms.send(tx, input as never)))).toMatch(/^send: /);
    }
    expect(await messages(database)).toEqual([]);
  });

  it('fails at once, never queueing, a text to a number on the STOP list', async () => {
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'STOP' });
    const result = await inOrg(database, ORG_A, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body: 'Hi', kind: 'notice' }),
    );
    expect(result).toMatchObject({ status: 'failed', reason: 'opted_out' });
    expect(w.jobs).toEqual([]);
    expect((await messages(database)).at(-1)).toMatchObject({ status: 'failed', error_code: 'opted_out' });
    // The STOP list is per business number: the other organization's number may still text.
    const theirs = await inOrg(database, ORG_B, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body: 'Hi', kind: 'notice' }),
    );
    expect(theirs.status).toBe('queued');
  });
});

describe('the sms.send job', () => {
  it('sends the queued text through the carrier that holds the number, and counts its segments', async () => {
    const id = await queue();
    expect(await run(ORG_A, id)).toBe('sent');
    expect(w.twilio.outbox()).toHaveLength(1);
    expect(w.twilio.outbox()[0]).toMatchObject({
      from: NUMBER_A,
      to: OTHER,
      body: 'See you tomorrow at 10.',
      statusUrl: statusUrlOf('twilio', 'rt_env_twilio', NUMBER_A),
    });
    const [row] = await messages(database);
    expect(row).toMatchObject({
      status: 'sent',
      carrier_message_id: w.twilio.outbox()[0]?.id,
      segments: 1,
      paid_by: 'deployment',
    });
    expect((await counters(ORG_A)).textSegments).toBe(1);
    const statuses = (await outbox(database, SMS_EVENTS.messageUpdated)).map((event) => event.payload.status);
    expect(statuses).toEqual(['sending', 'sent']);
    // Run again (a job delivered twice), it sends nothing more.
    expect(await run(ORG_A, id)).toBe('skipped');
    expect(w.twilio.outbox()).toHaveLength(1);
  });

  it("goes through the organization's own account when it holds the number, paid by the organization", async () => {
    const own = await moveToOwnTelnyx(database, w, ORG_A, NUMBER_A);
    const id = await queue();
    expect(await run(ORG_A, id)).toBe('sent');
    expect(w.telnyx.outbox()).toHaveLength(1);
    expect(w.telnyx.outbox()[0]).toMatchObject({
      account: own.id,
      from: NUMBER_A,
      statusUrl: statusUrlOf('telnyx', own.routeToken, NUMBER_A),
    });
    expect(w.twilio.outbox()).toEqual([]);
    expect((await messages(database))[0]).toMatchObject({ carrier: 'telnyx', credential_id: own.id, paid_by: 'org' });
    expect((await counters(ORG_A)).ownKeyTextSegments).toBe(1);
    expect(w.lookup.lookups.map((lookup) => lookup.id)).toEqual(['telnyx']);
  });

  it('answers a reply from the number of the thread it belongs to', async () => {
    await asCore(database, ORG_A, (db) =>
      db
        .insertInto('core.phone_numbers')
        .values({
          id: `num_second${n}`,
          org_id: ORG_A,
          e164: '+15145550133',
          capabilities: ['voice', 'sms'],
          carrier: 'twilio',
          carrier_number_id: `PN_second${n}`,
          credential_id: 'env:twilio',
        })
        .execute(),
    );
    await w.twilio.holdNumber('+15145550133' as never, `${ORIGIN}/hooks/twilio/rt_env_twilio/sms`);
    await w.receive({ to: '+15145550133', from: OTHER, body: 'Hi' });
    const id = await queue();
    await run(ORG_A, id);
    expect(w.twilio.outbox()[0]?.from).toBe('+15145550133');
  });

  it('sends with no status URL, and warns once, without a public origin', async () => {
    w = world(database, { publicOrigin: null });
    await holdNumbers(w);
    for (let i = 0; i < 2; i += 1) await run(ORG_A, await queue());
    expect(w.twilio.outbox().map((text) => text.statusUrl)).toEqual([null, null]);
    expect(w.lines.filter((line) => JSON.stringify(line).includes('VOICE_PUBLIC_ORIGIN'))).toHaveLength(1);
  });

  it('waits, without moving to another carrier or account, while the one holding the number is down', async () => {
    const id = await queue();
    w.twilio.failNext('sendText', 'unavailable');
    expect(await refusal(run(ORG_A, id))).toContain('trying again later');
    expect((await messages(database))[0]).toMatchObject({ status: 'queued' });
    expect(w.telnyx.outbox()).toEqual([]);
    expect(w.lookup.lookups.map((lookup) => lookup.id)).toEqual(['twilio']);
    // The next try goes.
    expect(await run(ORG_A, id)).toBe('sent');
  });

  const unusable: Array<[string, () => void | Promise<void>]> = [
    ["the account's key can't be read (Q247)", () => void w.unreadable.add('env:twilio')],
    [
      "the number's carrier isn't coded here",
      () =>
        asCore(database, ORG_A, (db) =>
          db
            .updateTable('core.phone_numbers')
            .set({ carrier: 'carrier_gone' })
            .where('id', '=', NUMBER_ID(ORG_A))
            .execute(),
        ).then(() => undefined),
    ],
  ];
  for (const [what, arrange] of unusable) {
    it(`waits while ${what}, and fails after the last try`, async () => {
      const id = await queue();
      await arrange();
      expect(await refusal(run(ORG_A, id))).toContain('waits: carrier_unavailable');
      expect((await messages(database))[0]?.status).toBe('queued');
      expect(w.lines.some((line) => line.msg === 'sms.send_waits')).toBe(true);
      expect(await run(ORG_A, id, true)).toBe('failed');
      expect((await messages(database))[0]).toMatchObject({ status: 'failed', error_code: 'carrier_unavailable' });
    });
  }

  it("fails at once when the carrier refuses the text, logging the failure's kind only", async () => {
    const id = await queue();
    w.twilio.failNext('sendText', 'invalid_request', `the number ${OTHER} can't take texts`);
    expect(await run(ORG_A, id)).toBe('failed');
    expect((await messages(database))[0]).toMatchObject({ status: 'failed', error_code: 'carrier_error' });
    expect(JSON.stringify(w.lines)).toContain('VendorError invalid_request');
    expect(JSON.stringify(w.lines)).not.toContain(OTHER);
  });

  it('fails a text after the last try when the carrier keeps failing', async () => {
    const id = await queue();
    w.twilio.failNext('sendText', 'timeout');
    expect(await run(ORG_A, id, true)).toBe('failed');
    expect((await messages(database))[0]).toMatchObject({ status: 'failed', error_code: 'carrier_error' });
  });

  it('charges the credits a text costs once it went, and gives them back when it did not', async () => {
    const start = (await counters(ORG_A)).remainingMilli;
    w.twilio.failNext('sendText', 'invalid_request');
    expect(await run(ORG_A, await queue())).toBe('failed');
    expect(await counters(ORG_A)).toMatchObject({ remainingMilli: start, heldMilli: 0 });
    w.twilio.failNext('sendText', 'timeout');
    const id = await queue();
    await expect(run(ORG_A, id)).rejects.toThrow('trying again later');
    expect(await counters(ORG_A)).toMatchObject({ remainingMilli: start, heldMilli: 0 });
    expect(await run(ORG_A, id)).toBe('sent');
    expect(await counters(ORG_A)).toMatchObject({ remainingMilli: start - 2_000, heldMilli: 0 });
  });

  it('fails a text the credits left do not pay for, sending nothing', async () => {
    w.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: 1_999 });
    const id = await queue();
    expect(await run(ORG_A, id)).toBe('failed');
    expect((await messages(database))[0]).toMatchObject({ status: 'failed', error_code: 'allowance' });
    expect(w.twilio.outbox()).toEqual([]);
    expect(await inOrg(database, ORG_A, (tx) => w.sms.canSend(tx, {}))).toEqual({ ok: false, reason: 'allowance' });
  });

  it('fails a text whose number replied STOP after it was queued', async () => {
    const id = await queue();
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'STOP' });
    expect(await run(ORG_A, id)).toBe('failed');
    expect((await messages(database)).find((row) => row.id === id)).toMatchObject({
      status: 'failed',
      error_code: 'opted_out',
    });
    expect(w.twilio.outbox()).toEqual([]);
  });

  it('never sends twice a text an earlier run claimed but did not finish', async () => {
    const id = await queue();
    await asSms(database, (trx) =>
      trx.updateTable('sms.messages').set({ status: 'sending' }).where('id', '=', id).execute(),
    );
    expect(await run(ORG_A, id)).toBe('failed');
    expect((await messages(database))[0]).toMatchObject({ status: 'failed', error_code: 'unknown_outcome' });
    expect(w.twilio.outbox()).toEqual([]);
  });

  it('runs as defined: IDs only, about four hours of tries', () => {
    expect(sendJob.name).toBe('sms.send');
    expect(SEND_RETRY.limit).toBe(8);
    expect(() => sendJob.data.parse({ orgId: ORG_A, messageId: 'sms_1', body: 'no' })).toThrow();
  });

  it("never sends another organization's text", async () => {
    const id = await queue(ORG_B);
    expect(await run(ORG_A, id)).toBe('skipped');
    expect(w.twilio.outbox()).toEqual([]);
  });
});

describe('the segments of a text', () => {
  it('are estimated as a carrier counts them', () => {
    expect(estimateSegments('a'.repeat(160))).toBe(1);
    expect(estimateSegments('a'.repeat(161))).toBe(2);
    expect(estimateSegments('a'.repeat(307))).toBe(3);
    // The euro sign and brackets take two places in the GSM alphabet.
    expect(estimateSegments('€'.repeat(80))).toBe(1);
    expect(estimateSegments('€'.repeat(81))).toBe(2);
    // One letter outside it makes the whole text the longer kind.
    expect(estimateSegments(`ж${'a'.repeat(69)}`)).toBe(1);
    expect(estimateSegments(`ж${'a'.repeat(70)}`)).toBe(2);
    expect(estimateSegments('🎉'.repeat(35))).toBe(1);
    expect(estimateSegments('🎉'.repeat(36))).toBe(2);
  });
});

describe('a verification code', () => {
  const CODE_TEXT = 'Your verification code is 482913. It expires in 10 minutes.';

  it("goes at once, in the caller's transaction, and is kept with its digits masked", async () => {
    const result = await inOrg(database, ORG_A, (tx) =>
      w.sms.send(tx, {
        to: OTHER as never,
        from: NUMBER_A as never,
        body: CODE_TEXT,
        kind: 'verification',
        sentBy: { kind: 'agent', id: null },
        source: { module: 'calls', id: 'call_1' },
      }),
    );
    expect(result).toMatchObject({ status: 'sent', segments: 1 });
    expect(w.jobs).toEqual([]);
    expect(w.twilio.outbox()[0]?.body).toBe(CODE_TEXT);
    const [row] = await messages(database);
    expect(row).toMatchObject({
      status: 'sent',
      purpose: 'verification',
      body: 'Your verification code is ••••••. It expires in •• minutes.',
      sent_by_kind: 'agent',
      source_module: 'calls',
      source_id: 'call_1',
    });
    const events = JSON.stringify(await outbox(database));
    expect(events).not.toContain('482913');
    expect(events).toContain('••••••');
    expect((await counters(ORG_A)).textSegments).toBe(1);
    expect(maskCode('٣٤ 12')).toBe('•• ••');
  });

  it('sends a claim code of AlloPages free, also with no credits left', async () => {
    w.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: 0 });
    const claim = { module: SMS_CLAIM_CODE_SOURCE, id: 'cmg_1' };
    const send = (source?: { module: string; id: string }) =>
      inOrg(database, ORG_A, (tx) =>
        w.sms.send(tx, {
          to: OTHER as never,
          body: CODE_TEXT,
          kind: 'verification',
          ...(source === undefined ? {} : { source }),
        }),
      );
    expect(await send()).toMatchObject({ status: 'failed', reason: 'allowance' });
    const sent = await send(claim);
    if (sent.status !== 'sent') throw new Error(JSON.stringify(sent));
    await w.deliver(
      w.twilio,
      await w.twilio.signedTextStatus({ messageId: sent.carrierMessageId, status: 'delivered' }),
    );
    expect(await counters(ORG_A)).toMatchObject({ remainingMilli: 0, usedMilli: 0, absorbedMilli: 0, textSegments: 1 });
  });

  it("answers failed at once when the carrier refuses, and is gone with the caller's rollback", async () => {
    w.twilio.failNext('sendText', 'unavailable');
    const result = await inOrg(database, ORG_A, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body: CODE_TEXT, kind: 'verification' }),
    );
    expect(result).toMatchObject({ status: 'failed', reason: 'carrier_error' });
    expect((await messages(database))[0]).toMatchObject({ status: 'failed', error_code: 'carrier_error' });
    await clearSms(database);
    w.twilio.failNext('sendText', 'unavailable');
    await refusal(
      withOrg(database.db, ORG_A, async (tx) => {
        await w.sms.send(tx, { to: OTHER as never, body: CODE_TEXT, kind: 'verification' });
        throw new Error('cant_text');
      }),
    );
    expect(await messages(database)).toEqual([]);
  });

  it('answers carrier_unavailable while the account holding the number is unusable, never another', async () => {
    w.unreadable.add('env:twilio');
    expect(await inOrg(database, ORG_A, (tx) => w.sms.canSend(tx, { from: NUMBER_A as never }))).toEqual({
      ok: false,
      reason: 'carrier_unavailable',
    });
    const result = await inOrg(database, ORG_A, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body: CODE_TEXT, kind: 'verification' }),
    );
    expect(result).toMatchObject({ status: 'failed', reason: 'carrier_unavailable' });
    expect(w.telnyx.outbox()).toEqual([]);
  });

  it("can't name another organization's number as the sender", async () => {
    expect(await inOrg(database, ORG_A, (tx) => w.sms.canSend(tx, { from: NUMBER_B as never }))).toEqual({
      ok: false,
      reason: 'no_sender',
    });
    expect(await inOrg(database, ORG_A, (tx) => w.sms.canSend(tx, { from: NUMBER_A as never }))).toEqual({ ok: true });
  });
});

describe('events', () => {
  it('are emitted as the sms module only', async () => {
    // The outbox of another module never holds an sms event.
    await queue();
    const calls = await withOrg(database.db, ORG_A, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx.selectFrom('calls.outbox').select('type').where('type', 'like', 'sms.%').execute(),
      ),
    );
    expect(calls).toEqual([]);
    // And the sms module's role can't write to another module's outbox.
    expect(
      await refusal(
        withOrg(database.db, ORG_A, (tx) =>
          inModule(tx, 'sms', (trx) =>
            trx
              // @ts-expect-error: a module's transaction is typed with its own tables and core's (ModuleTables)
              .insertInto('calls.outbox')
              .values({
                org_id: ORG_A,
                type: 'x',
                aggregate_type: 'x',
                aggregate_id: 'x',
                aggregate_version: '1',
                payload: '{}',
              })
              .execute(),
          ),
        ),
      ),
    ).not.toBe('none');
  });
});
