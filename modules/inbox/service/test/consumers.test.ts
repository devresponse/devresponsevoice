// The projection (src/consumers.ts, src/projection.ts, the baseline's functions): each source module's
// events, sent again, out of order, deleted, linked to a contact, merged; a new conversation after
// done; a snoozed conversation woken; the counts in inbox.projection_state.

import { emit, inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { consumers } from '../src/consumers.ts';
import {
  addAgent,
  addCall,
  addCallback,
  addContact,
  addVoicemail,
  asModule,
  chatMessage,
  clearAll,
  clock,
  contactEvent,
  conversations,
  deliver,
  emailMessage,
  inboxOutbox,
  items,
  minutes,
  ORG_A,
  ORG_B,
  publish,
  relay,
  smsMessage,
  threads,
} from './helpers.ts';

const database = useTestDatabase();
const AGENT = 'agt_1';

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
  await addAgent(database, ORG_A, AGENT);
  await addAgent(database, ORG_B, 'agt_b');
});

let n = 0;
beforeEach(async () => {
  await clearAll(database);
  n += 1;
});

/** A number no other test uses. */
const phone = (i = 0) => `+1416777${String(n * 10 + i).padStart(4, '0')}`;
const mail = (i = 0) => `ana${n}_${i}@example.test`;
const id = (prefix: string, i = 0) => `${prefix}_${n}_${i}`;

async function setStatus(conversationId: string, status: string, snoozedUntil: Date | null = null) {
  await asModule(database, 'inbox', (trx) =>
    trx
      .updateTable('inbox.conversations')
      .set({ status, snoozed_until: snoozedUntil })
      .where('id', '=', conversationId)
      .execute(),
  );
}

describe('the consumers', () => {
  it('are the inbox module’s, one per source module', () => {
    expect(consumers.map((one) => [one.consumer, one.module])).toEqual([
      ['inbox_calls', 'inbox'],
      ['inbox_chat', 'inbox'],
      ['inbox_sms', 'inbox'],
      ['inbox_email', 'inbox'],
      ['inbox_contacts', 'inbox'],
    ]);
  });
});

describe('sms', () => {
  it('makes one conversation per number, waiting for the team until somebody answers', async () => {
    const t0 = clock.now();
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({ id: id('m', 1), thread: id('t'), from: phone(), at: t0, text: 'First' }),
      smsMessage({ id: id('m', 2), thread: id('t'), from: phone(), at: minutes(1, t0), text: 'Second' }),
    );
    let [c] = await conversations(database);
    expect(c).toMatchObject({
      identity_key: `phone:${phone()}`,
      contact_id: null,
      status: 'open',
      item_count: 2,
      needs_action: true,
      preview: 'Second',
      channels: ['sms'],
    });
    expect(c?.last_incoming_at?.toISOString()).toBe(minutes(1, t0).toISOString());

    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({
        id: id('m', 3),
        thread: id('t'),
        direction: 'outgoing',
        to: phone(),
        at: minutes(2, t0),
        text: 'Hi Ana',
      }),
    );
    [c] = await conversations(database);
    expect(c).toMatchObject({ item_count: 3, needs_action: false, preview: 'Hi Ana' });
    const outgoing = (await items(database)).at(-1);
    expect(outgoing).toMatchObject({ kind: 'outgoing', author_kind: 'system', delivery: 'pending' });
  });

  it('applies a repeated event once and never lets an older version win', async () => {
    const t0 = clock.now();
    const queued = smsMessage({ id: id('m'), thread: id('t'), direction: 'outgoing', to: phone(), at: t0, version: 1 });
    const delivered = smsMessage({
      type: 'updated',
      id: id('m'),
      thread: id('t'),
      direction: 'outgoing',
      to: phone(),
      at: t0,
      version: 3,
      status: 'delivered',
    });
    const sent = smsMessage({
      type: 'updated',
      id: id('m'),
      thread: id('t'),
      direction: 'outgoing',
      to: phone(),
      at: t0,
      version: 2,
      status: 'sent',
    });
    await deliver(database, 'sms', ORG_A, queued, delivered, sent, delivered);
    const all = await items(database);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ delivery: 'delivered', source_version: '3' });
    const state = await withPlatform(database.db, (tx) =>
      inModule(tx, 'inbox', (trx) =>
        trx
          .selectFrom('inbox.projection_state')
          .selectAll()
          .where('source_module', '=', 'sms')
          .executeTakeFirstOrThrow(),
      ),
    );
    expect(Number(state.events_applied)).toBeGreaterThanOrEqual(2);
    expect(Number(state.events_skipped)).toBeGreaterThanOrEqual(2);
  });

  it('ends up the same whichever order the messages come in', async () => {
    const t0 = clock.now();
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({
        id: id('m', 2),
        thread: id('t'),
        direction: 'outgoing',
        to: phone(),
        at: minutes(5, t0),
        text: 'Answer',
      }),
      smsMessage({ id: id('m', 1), thread: id('t'), from: phone(), at: t0, text: 'Question' }),
    );
    const [c] = await conversations(database);
    expect(c).toMatchObject({ item_count: 2, needs_action: false, preview: 'Answer' });
    expect(c?.first_item_at?.toISOString()).toBe(t0.toISOString());
  });

  it('removes a deleted message, and a thread with nothing left', async () => {
    const t0 = clock.now();
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({ id: id('m', 1), thread: id('t'), from: phone(), at: t0, text: 'One' }),
      smsMessage({ id: id('m', 2), thread: id('t'), from: phone(), at: minutes(1, t0), text: 'Two' }),
    );
    await deliver(database, 'sms', ORG_A, {
      type: 'sms.message.deleted.v1',
      aggregateId: id('m', 2),
      version: 2,
      payload: { message_id: id('m', 2), thread_id: id('t') },
    });
    expect(await conversations(database)).toMatchObject([{ item_count: 1, preview: 'One' }]);
    await deliver(database, 'sms', ORG_A, {
      type: 'sms.thread.deleted.v1',
      aggregateId: id('t'),
      payload: { thread_id: id('t') },
    });
    expect(await items(database)).toEqual([]);
    expect(await conversations(database)).toEqual([]);
    expect(await threads(database)).toEqual([]);
  });

  it('starts a new conversation when somebody writes again after it was done', async () => {
    const t0 = clock.now();
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m', 1), thread: id('t'), from: phone(), at: t0 }));
    const [first] = await conversations(database);
    await setStatus(first?.id as string, 'done');
    // A delivery update of the done conversation's message stays where it is.
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({ id: id('m', 2), thread: id('t'), direction: 'outgoing', to: phone(), at: minutes(1, t0) }),
    );
    expect(await conversations(database)).toHaveLength(1);
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({ id: id('m', 3), thread: id('t'), from: phone(), at: minutes(9, t0), text: 'Again' }),
    );
    const all = await conversations(database);
    expect(all.map((c) => [c.status, c.item_count])).toEqual([
      ['done', 2],
      ['open', 1],
    ]);
    expect(all[1]?.preview).toBe('Again');
    expect((await threads(database))[0]?.conversation_id).toBe(all[1]?.id);
  });

  it('wakes a snoozed conversation with a new message, and says so', async () => {
    const t0 = clock.now();
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m', 1), thread: id('t'), from: phone(), at: t0 }));
    const [c] = await conversations(database);
    await setStatus(c?.id as string, 'snoozed', minutes(600, t0));
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({ id: id('m', 2), thread: id('t'), from: phone(), at: minutes(1, t0) }),
    );
    expect(await conversations(database)).toMatchObject([
      { id: c?.id, status: 'open', snoozed_until: null, item_count: 2 },
    ]);
    const updated = await inboxOutbox(database, 'inbox.conversation.updated.v1');
    expect(updated.at(-1)?.payload).toMatchObject({ conversation_id: c?.id, status: 'open', changed: ['status'] });
  });

  it('keeps each organization’s messages in its own inbox', async () => {
    const t0 = clock.now();
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m', 1), thread: id('t', 1), from: phone(), at: t0 }));
    await deliver(database, 'sms', ORG_B, smsMessage({ id: id('m', 2), thread: id('t', 2), from: phone(), at: t0 }));
    expect(await conversations(database, ORG_A)).toHaveLength(1);
    expect(await conversations(database, ORG_B)).toHaveLength(1);
    expect((await items(database, ORG_B))[0]?.source_id).toBe(id('m', 2));
    expect((await conversations(database, ORG_A))[0]?.id).not.toBe((await conversations(database, ORG_B))[0]?.id);
  });

  it('shows a reply the channel could not send as a failed activity', async () => {
    const t0 = clock.now();
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m'), thread: id('t'), from: phone(), at: t0 }));
    const [c] = await conversations(database);
    await deliver(database, 'sms', ORG_A, {
      type: 'sms.reply.failed.v1',
      aggregateId: id('r'),
      payload: {
        org_id: ORG_A,
        reply_id: id('r'),
        conversation_id: c?.id,
        code: 'opted_out',
        message: 'The number opted out.',
      },
    });
    const failed = (await items(database)).find((one) => one.kind === 'activity');
    expect(failed).toMatchObject({
      channel: 'system',
      delivery: 'failed',
      source_id: `reply:${id('r')}`,
      preview: 'A reply could not be sent: The number opted out.',
    });
    expect((await conversations(database))[0]).toMatchObject({ preview: 'Hello there', needs_action: true });
  });
});

describe('email', () => {
  it('groups an address’s threads into its one open conversation, with the first subject', async () => {
    const t0 = clock.now();
    await deliver(
      database,
      'email',
      ORG_A,
      emailMessage({ id: id('e', 1), thread: id('t', 1), from: mail(), subject: 'Order 42', at: t0 }),
      emailMessage({
        id: id('e', 2),
        thread: id('t', 2),
        from: mail().toUpperCase(),
        subject: 'Invoice',
        at: minutes(3, t0),
      }),
    );
    const all = await conversations(database);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      identity_key: `email:${mail()}`,
      subject: 'Order 42',
      item_count: 2,
      channels: ['email'],
    });
    expect((await items(database)).map((one) => one.subject)).toEqual(['Order 42', 'Invoice']);
  });
});

describe('contacts', () => {
  it('puts a contact’s number and address into one conversation when core links them', async () => {
    const t0 = clock.now();
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m'), thread: id('t', 1), from: phone(), at: t0 }));
    await deliver(
      database,
      'email',
      ORG_A,
      emailMessage({ id: id('e'), thread: id('t', 2), from: mail(), at: minutes(1, t0) }),
    );
    expect(await conversations(database)).toHaveLength(2);

    const identities = [
      { kind: 'phone' as const, value: phone() },
      { kind: 'email' as const, value: mail() },
    ];
    await addContact(database, ORG_A, id('con'), identities);
    await deliver(database, 'core', ORG_A, contactEvent('created', id('con'), identities));
    const all = await conversations(database);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      contact_id: id('con'),
      identity_key: null,
      item_count: 2,
      channels: ['email', 'sms'],
    });
    expect((await threads(database)).map((one) => one.contact_id)).toEqual([id('con'), id('con')]);
  });

  it('files a message from a known number under its contact straight away', async () => {
    await addContact(database, ORG_A, id('con'), [{ kind: 'phone', value: phone() }]);
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m'), thread: id('t'), from: phone(), at: clock.now() }));
    expect(await conversations(database)).toMatchObject([{ contact_id: id('con'), identity_key: null }]);
  });

  it('merges the conversations of a merged contact into the survivor’s', async () => {
    const t0 = clock.now();
    await addContact(database, ORG_A, id('a'), [{ kind: 'phone', value: phone(1) }]);
    await addContact(database, ORG_A, id('b'), [{ kind: 'email', value: mail() }]);
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m'), thread: id('t', 1), from: phone(1), at: t0 }));
    await deliver(
      database,
      'email',
      ORG_A,
      emailMessage({ id: id('e'), thread: id('t', 2), from: mail(), at: minutes(1, t0) }),
    );
    expect((await conversations(database)).map((c) => c.contact_id)).toEqual([id('a'), id('b')]);

    await asModule(database, 'core', async (trx) => {
      await trx
        .updateTable('core.contact_identities')
        .set({ contact_id: id('a') })
        .where('contact_id', '=', id('b'))
        .execute();
      await trx
        .updateTable('core.contacts')
        .set({ merged_into_id: id('a') })
        .where('id', '=', id('b'))
        .execute();
    });
    await deliver(database, 'core', ORG_A, contactEvent('merged', id('b'), [], id('a')));
    const all = await conversations(database);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ contact_id: id('a'), item_count: 2 });
  });

  it('gives a deleted contact’s conversation back its number', async () => {
    await addContact(database, ORG_A, id('con'), [{ kind: 'phone', value: phone() }]);
    await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m'), thread: id('t'), from: phone(), at: clock.now() }));
    await asModule(database, 'core', (trx) => trx.deleteFrom('core.contacts').where('id', '=', id('con')).execute());
    await deliver(database, 'core', ORG_A, contactEvent('deleted', id('con'), [{ kind: 'phone', value: phone() }]));
    expect(await conversations(database)).toMatchObject([
      { contact_id: null, identity_key: `phone:${phone()}`, item_count: 1 },
    ]);
    expect((await threads(database))[0]?.contact_id).toBeNull();
  });
});

describe('calls', () => {
  it('shows a call, its message for the team and a voicemail, and drops a deleted call', async () => {
    const t0 = clock.now();
    const callId = await addCall(database, ORG_A, {
      agentId: AGENT,
      from: phone(),
      summary: 'Asked about prices.',
      createdAt: t0,
    });
    const messageId = await addCallback(database, ORG_A, {
      callId,
      from: phone(),
      body: 'Call me back',
      createdAt: minutes(1, t0),
    });
    const voicemailId = await addVoicemail(database, ORG_A, {
      from: phone(),
      transcript: 'Hello, it is Ana',
      createdAt: minutes(2, t0),
    });
    await deliver(
      database,
      'calls',
      ORG_A,
      {
        type: 'calls.call.ended.v1',
        aggregateId: callId,
        payload: { call_id: callId, direction: 'inbound', outcome: 'completed' },
      },
      {
        type: 'calls.callback.requested.v1',
        aggregateId: messageId,
        payload: { message_id: messageId, call_id: callId },
      },
      {
        type: 'calls.voicemail.received.v1',
        aggregateId: voicemailId,
        payload: { voicemail_id: voicemailId, message_id: voicemailId },
      },
    );
    const all = await items(database);
    expect(all.map((one) => [one.channel, one.kind, one.needs_action])).toEqual([
      ['call', 'incoming', false],
      ['call', 'incoming', true],
      ['voicemail', 'incoming', true],
    ]);
    expect(all[0]).toMatchObject({ preview: 'Asked about prices.', body_ref: `/v1/calls/${callId}` });
    expect(all[1]).toMatchObject({ subject: 'Message', preview: 'Call me back', author_name: 'Ana' });
    expect(all[2]).toMatchObject({ preview: 'Hello, it is Ana' });
    let [c] = await conversations(database);
    expect(await conversations(database)).toHaveLength(1);
    expect(c).toMatchObject({ identity_key: `phone:${phone()}`, needs_action: true, channels: ['call', 'voicemail'] });

    // Handled: the message waits no more.
    await asModule(database, 'calls', async (trx) => {
      await trx
        .updateTable('calls.callback_requests')
        .set({ handled_at: clock.now() })
        .where('id', '=', messageId)
        .execute();
      await trx
        .updateTable('calls.voicemails')
        .set({ handled_at: clock.now() })
        .where('id', '=', voicemailId)
        .execute();
    });
    await deliver(
      database,
      'calls',
      ORG_A,
      { type: 'calls.callback.handled.v1', aggregateId: messageId, version: 2, payload: { message_id: messageId } },
      {
        type: 'calls.voicemail.handled.v1',
        aggregateId: voicemailId,
        version: 2,
        payload: { message_id: voicemailId },
      },
    );
    [c] = await conversations(database);
    expect(c?.needs_action).toBe(false);

    await deliver(database, 'calls', ORG_A, {
      type: 'calls.call.deleted.v1',
      aggregateId: callId,
      version: 3,
      payload: { call_id: callId, contact_id: null },
    });
    expect((await items(database)).map((one) => one.source_id)).toEqual([messageId, voicemailId]);
  });

  it('ignores an event whose record is gone', async () => {
    await deliver(database, 'calls', ORG_A, {
      type: 'calls.call.ended.v1',
      aggregateId: 'call_gone',
      payload: { call_id: 'call_gone' },
    });
    expect(await items(database)).toEqual([]);
  });
});

describe('chat', () => {
  it('shows a website chat and a hand-off, in the visitor’s conversation', async () => {
    const t0 = clock.now();
    await deliver(
      database,
      'chat',
      ORG_A,
      chatMessage({ id: id('cm', 1), conversation: id('chc'), at: t0, text: 'Open Sunday?' }),
      chatMessage({
        id: id('cm', 2),
        conversation: id('chc'),
        sender: 'agent',
        at: minutes(1, t0),
        text: 'Yes, 10 to 4.',
      }),
      {
        type: 'chat.handoff.requested.v1',
        aggregateId: id('ho'),
        payload: {
          handoff_id: id('ho'),
          conversation_id: id('chc'),
          contact_id: null,
          urgent: false,
          handled_at: null,
        },
      },
    );
    // The short hand-off payload names no time: the item takes the event's.
    const all = (await items(database)).sort((a, b) => a.source_id.localeCompare(b.source_id));
    expect(all.map((one) => [one.source_id, one.channel, one.kind, one.author_kind, one.needs_action])).toEqual([
      [id('cm', 1), 'chat', 'incoming', 'contact', false],
      [id('cm', 2), 'chat', 'outgoing', 'agent', false],
      [id('ho'), 'chat', 'incoming', 'contact', true],
    ]);
    expect(all[2]).toMatchObject({ subject: 'Request for the team' });
    expect(await conversations(database)).toMatchObject([{ identity_key: `chat:${id('chc')}`, needs_action: true }]);
    await deliver(database, 'chat', ORG_A, {
      type: 'chat.handoff.handled.v1',
      aggregateId: id('ho'),
      version: 2,
      payload: { handoff_id: id('ho'), conversation_id: id('chc'), handled_at: clock.now().toISOString() },
    });
    expect((await conversations(database))[0]?.needs_action).toBe(false);
    // The retention purge deletes the hand-off and leaves the conversation: its item goes, the chat stays.
    await deliver(database, 'chat', ORG_A, {
      type: 'chat.handoff.deleted.v1',
      aggregateId: id('ho'),
      version: 3,
      payload: { handoff_id: id('ho'), conversation_id: id('chc'), contact_id: null },
    });
    expect((await items(database)).map((one) => one.source_id).sort()).toEqual([id('cm', 1), id('cm', 2)]);
    expect(await conversations(database)).toMatchObject([{ identity_key: `chat:${id('chc')}`, needs_action: false }]);
  });

  it('files a Telegram chat under its channel, and drops a deleted chat', async () => {
    await deliver(
      database,
      'chat',
      ORG_A,
      chatMessage({
        id: id('cm'),
        conversation: id('chc'),
        channel: 'telegram',
        at: clock.now(),
        identities: [{ kind: 'telegram', value: `tg${n}` }],
      }),
    );
    expect(await conversations(database)).toMatchObject([{ identity_key: `telegram:tg${n}`, channels: ['telegram'] }]);
    await deliver(database, 'chat', ORG_A, {
      type: 'chat.conversation.deleted.v1',
      aggregateId: id('chc'),
      version: 9,
      payload: { conversation_id: id('chc'), channel: 'telegram', contact_id: null },
    });
    expect(await conversations(database)).toEqual([]);
  });

  it('shows a chat reply that could not go out', async () => {
    await deliver(database, 'chat', ORG_A, chatMessage({ id: id('cm'), conversation: id('chc'), at: clock.now() }));
    const [c] = await conversations(database);
    await deliver(database, 'chat', ORG_A, {
      type: 'chat.reply.failed.v1',
      aggregateId: id('r'),
      payload: {
        reply_id: id('r'),
        conversation_id: c?.id,
        code: 'conflict',
        message: "The visitor's chat has ended.",
      },
    });
    expect((await items(database)).find((one) => one.kind === 'activity')).toMatchObject({
      channel: 'system',
      delivery: 'failed',
      source_module: 'chat',
    });
  });
});

describe('an event outside any organization', () => {
  it('is counted and leaves the inbox alone', async () => {
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'sms', () =>
        emit(tx, {
          type: 'sms.thread.updated.v1',
          aggregateType: 'sms_thread',
          aggregateId: 'smst_platform',
          aggregateVersion: 1,
          payload: { thread_id: 'smst_platform' },
        }),
      ),
    );
    await relay(database);
    expect(await threads(database)).toEqual([]);
  });
});

void publish;
