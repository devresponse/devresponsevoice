// The carriers' `sms` webhooks, as call setup passes them on (src/inbound.ts): a text received is kept
// in its thread with the contact core gives its number, an opt-out word puts the number on the STOP
// list and withdraws consent, START takes it off, and a status moves a text forward and counts its
// segments, each in the organization of the business number it names, signed by the account that
// holds it.

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { SMS_EVENTS } from '../src/events.ts';
import { isOptIn, isOptOut, keywordOf } from '../src/words.ts';
import {
  addContact,
  asCore,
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
  OTHER,
  optOuts,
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

const logged = () => JSON.stringify(w.lines);
const counters = (orgId: string) => inOrg(database, orgId, (tx) => w.limits.counters(tx));

describe('a text received', () => {
  it("is kept in a new thread of the number it was sent to, linked to the number's contact", async () => {
    await addContact(database, ORG_B, `con_in${n}`, [OTHER]);
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Can I come at 3?' });
    const [thread] = await threads(database);
    expect(thread).toMatchObject({
      org_id: ORG_B,
      phone_number_id: NUMBER_ID(ORG_B),
      other_e164: OTHER,
      contact_id: `con_in${n}`,
      opted_out_at: null,
    });
    const [message] = await messages(database);
    expect(message).toMatchObject({
      org_id: ORG_B,
      thread_id: thread?.id,
      direction: 'inbound',
      body: 'Can I come at 3?',
      status: 'received',
      carrier: 'twilio',
      credential_id: 'env:twilio',
      purpose: null,
    });
    expect(message?.id.startsWith('sms_')).toBe(true);
    expect(thread?.id.startsWith('smt_')).toBe(true);
    const events = await outbox(database);
    expect(events.map((event) => event.type)).toEqual([SMS_EVENTS.threadUpdated, SMS_EVENTS.messageReceived]);
    expect(events[1]?.payload).toMatchObject({
      message_id: message?.id,
      thread_id: thread?.id,
      contact_id: `con_in${n}`,
      direction: 'incoming',
      from: OTHER,
      to: NUMBER_B,
      preview: 'Can I come at 3?',
      status: 'received',
      reply_id: null,
    });
    expect(events.every((event) => event.org_id === ORG_B)).toBe(true);
    // Never a body or a number in the logs.
    expect(logged()).not.toContain('come at');
    expect(logged()).not.toContain(OTHER);
  });

  it('keeps later texts in the same thread, and a repeated webhook once', async () => {
    const request = await w.twilio.signedIncomingText({ to: NUMBER_A as never, from: OTHER, body: 'Hello' });
    await w.deliver(w.twilio, request);
    await w.deliver(w.twilio, request);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Still there?' });
    expect(await threads(database)).toHaveLength(1);
    expect((await messages(database)).map((row) => row.body)).toEqual(['Hello', 'Still there?']);
    expect(w.lines.filter((line) => line.msg === 'sms.received').map((line) => line.repeat)).toEqual([
      false,
      true,
      false,
    ]);
    // One credit for each text's segment, once.
    expect(await counters(ORG_A)).toMatchObject({ textSegmentsReceived: 2, usedMilli: 2_000 });
  });

  it("links the number's contact as it stands after a merge", async () => {
    await addContact(database, ORG_A, `con_first${n}`, [OTHER]);
    await addContact(database, ORG_A, `con_keep${n}`, []);
    await asCore(database, ORG_A, (trx) =>
      trx
        .updateTable('core.contacts')
        .set({ merged_into_id: `con_keep${n}` })
        .where('id', '=', `con_first${n}`)
        .execute(),
    );
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi' });
    expect((await threads(database))[0]?.contact_id).toBe(`con_keep${n}`);
  });

  it("never links another organization's contact", async () => {
    await addContact(database, ORG_A, `con_a${n}`, [OTHER]);
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Hi' });
    expect((await threads(database))[0]).toMatchObject({ org_id: ORG_B, contact_id: null });
  });

  it("drops a text to a number no organization holds, or signed by an account that doesn't hold it", async () => {
    await w.twilio.holdNumber('+15145550199' as never, 'https://voice.example.test/hooks/twilio/rt_env_twilio/sms');
    await w.receive({ to: '+15145550199', from: OTHER, body: 'Hi' });
    // The organization's number moved to its own account: the operator's account no longer speaks for it.
    await moveToOwnTelnyx(database, w, ORG_A, NUMBER_A);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi', carrier: w.twilio });
    expect(await messages(database)).toEqual([]);
    expect(w.lines.filter((line) => line.msg === 'sms.received_not_ours')).toHaveLength(2);
    // Its own account does.
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi', carrier: w.telnyx });
    expect(await messages(database)).toHaveLength(1);
    expect((await messages(database))[0]).toMatchObject({ org_id: ORG_A, carrier: 'telnyx' });
  });

  it('keeps nothing from a sender with no number', async () => {
    await w.receive({ to: NUMBER_A, from: 'ACME', body: 'Your code is 1234' });
    expect(await messages(database)).toEqual([]);
    expect(w.lines.some((line) => line.msg === 'sms.received_from_no_number')).toBe(true);
  });
});

describe('opt-out words', () => {
  it('put the number on the STOP list of the number it was sent to, and withdraw consent to texts', async () => {
    await w.receive({ to: NUMBER_B, from: OTHER, body: ' stop ' });
    const stopped = await optOuts(database);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      org_id: ORG_B,
      phone_number_id: NUMBER_ID(ORG_B),
      other_e164: OTHER,
      keyword: 'STOP',
    });
    const [thread] = await threads(database);
    expect(thread?.opted_out_at).not.toBeNull();
    const records = w.consent.recordsOf(ORG_B);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      phone: OTHER,
      channel: 'sms',
      purpose: 'any',
      status: 'withdrawn',
      source: { kind: 'message' },
      wording: 'stop',
    });
    expect(w.consent.recordsOf(ORG_A)).toEqual([]);
    // The text itself is kept too.
    expect((await messages(database)).map((row) => row.body)).toEqual([' stop ']);
    const threadEvents = await outbox(database, SMS_EVENTS.threadUpdated);
    expect(threadEvents.at(-1)?.payload.opted_out_at).not.toBeNull();
    expect(logged()).not.toContain(OTHER);
  });

  it('withdraw consent once for a repeated webhook', async () => {
    const request = await w.twilio.signedIncomingText({ to: NUMBER_A as never, from: OTHER, body: 'ARRÊT' });
    await w.deliver(w.twilio, request);
    await w.deliver(w.twilio, request);
    expect(w.consent.recordsOf(ORG_A)).toHaveLength(1);
    expect(await optOuts(database)).toHaveLength(1);
  });

  it('keep the STOP list and log an error while consent is not wired', async () => {
    w = world(database, { consent: false });
    await holdNumbers(w);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'STOP' });
    expect(await optOuts(database)).toHaveLength(1);
    expect(w.lines.some((line) => line.msg === 'sms.consent_not_wired' && line.level === 'error')).toBe(true);
  });

  it('START or UNSTOP takes the number off the STOP list, and records no consent', async () => {
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'STOP' });
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'unstop' });
    expect(await optOuts(database)).toEqual([]);
    expect((await threads(database))[0]?.opted_out_at).toBeNull();
    expect(w.consent.recordsOf(ORG_A)).toHaveLength(1);
    expect(w.lines.some((line) => line.msg === 'sms.opt_in')).toBe(true);
  });

  it('are known in English and French, in any case, only as the whole text', () => {
    for (const word of ['STOP', 'stop', ' Unsubscribe ', 'arrêt', 'ARRET', 'quit', 'stopall', 'End', 'cancel']) {
      expect(isOptOut(word)).toBe(true);
    }
    for (const text of ['stop calling me', 'STOP!', 'hello', '', 'start']) expect(isOptOut(text)).toBe(false);
    for (const text of ['START', ' unstop ']) expect(isOptIn(text)).toBe(true);
    expect(isOptIn('stop')).toBe(false);
    expect(keywordOf(' arrêt ')).toBe('ARRÊT');
  });
});

describe('a text status', () => {
  async function sendOne(orgId = ORG_A, body = 'Your appointment is confirmed.') {
    const result = await inOrg(database, orgId, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body, kind: 'verification' }),
    );
    if (result.status !== 'sent') throw new Error(JSON.stringify(result));
    return result;
  }

  it('moves the text forward and counts its settled segments in the organization of the number that sent it', async () => {
    const sent = await sendOne();
    const before = (await counters(ORG_A)).textSegments;
    await w.deliver(
      w.twilio,
      await w.twilio.signedTextStatus({ messageId: sent.carrierMessageId, status: 'delivered' }),
    );
    expect((await messages(database))[0]).toMatchObject({ status: 'delivered', segments: 1 });
    // A recount replaces the count the send made.
    expect((await counters(ORG_A)).textSegments).toBe(before);
    expect((await counters(ORG_B)).textSegments).toBe(0);
    const updates = await outbox(database, SMS_EVENTS.messageUpdated);
    expect(updates.at(-1)?.payload).toMatchObject({
      status: 'delivered',
      direction: 'outgoing',
      from: NUMBER_A,
      to: OTHER,
    });
  });

  it('never moves a text back, and keeps why it failed', async () => {
    const sent = await sendOne();
    await w.deliver(
      w.twilio,
      await w.twilio.signedTextStatus({ messageId: sent.carrierMessageId, status: 'undelivered' }),
    );
    await w.deliver(w.twilio, await w.twilio.signedTextStatus({ messageId: sent.carrierMessageId, status: 'sent' }));
    expect((await messages(database))[0]).toMatchObject({ status: 'undelivered', error_code: 'carrier_undelivered' });
  });

  it('corrects what a text cost to the segments the carrier settled, and frees one that failed', async () => {
    const start = (await counters(ORG_A)).remainingMilli;
    const long = await sendOne();
    const segments = { messageId: long.carrierMessageId, status: 'delivered', segments: 3 } as const;
    await w.deliver(w.twilio, await w.twilio.signedTextStatus(segments));
    expect(await counters(ORG_A)).toMatchObject({ remainingMilli: start - 6_000, textSegments: 3 });
    const failed = await sendOne();
    await w.deliver(
      w.twilio,
      await w.twilio.signedTextStatus({ messageId: failed.carrierMessageId, status: 'failed' }),
    );
    expect(await counters(ORG_A)).toMatchObject({ remainingMilli: start - 6_000, textSegments: 3 });
  });

  it('charges nothing for a text the sms module never kept', async () => {
    const sent = await w.twilio.sendText({
      from: NUMBER_A as never,
      to: OTHER as never,
      body: 'Sent before texts were kept',
      statusUrl: `https://voice.example.test/hooks/twilio/rt_env_twilio/sms?number=${encodeURIComponent(NUMBER_A)}`,
    });
    await w.deliver(w.twilio, await w.twilio.signedTextStatus({ messageId: sent.id, status: 'delivered' }));
    expect((await counters(ORG_A)).textSegments).toBe(0);
    expect(await messages(database)).toEqual([]);
  });

  it('counts nothing for a status with no number, a number no organization holds, or the wrong account', async () => {
    for (const statusUrl of [
      'https://voice.example.test/hooks/twilio/rt_env_twilio/sms',
      `https://voice.example.test/hooks/twilio/rt_env_twilio/sms?number=${encodeURIComponent('+15145550199')}`,
    ]) {
      const sent = await w.twilio.sendText({ from: NUMBER_A as never, to: OTHER as never, body: 'Hello', statusUrl });
      await w.deliver(w.twilio, await w.twilio.signedTextStatus({ messageId: sent.id, status: 'delivered' }));
    }
    await asCore(database, ORG_A, (db) =>
      db
        .updateTable('core.phone_numbers')
        .set({ credential_id: 'cred_elsewhere' })
        .where('e164', '=', NUMBER_A)
        .execute(),
    );
    const sent = await w.twilio.sendText({
      from: NUMBER_A as never,
      to: OTHER as never,
      body: 'Hello',
      statusUrl: `https://voice.example.test/hooks/twilio/rt_env_twilio/sms?number=${encodeURIComponent(NUMBER_A)}`,
    });
    await w.deliver(w.twilio, await w.twilio.signedTextStatus({ messageId: sent.id, status: 'delivered' }));
    expect((await counters(ORG_A)).textSegments).toBe(0);
    expect(w.lines.filter((line) => line.msg === 'sms.status_not_ours')).toHaveLength(3);
    expect(NUMBER_B).not.toBe(NUMBER_A);
  });
});
