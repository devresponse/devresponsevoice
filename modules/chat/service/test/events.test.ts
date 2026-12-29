// The chat module's events (db/migrations chat baseline header; src/events.ts): each change the inbox
// shows is in chat.outbox, in the change's transaction, with what an inbox item needs.

import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { appChatJob, runAppChat } from '../src/app-chats.ts';
import { CHAT_EVENTS, PREVIEW_CHARS, preview } from '../src/events.ts';
import { setHandoffHandled } from '../src/handoffs.ts';
import { purgeChats } from '../src/jobs.ts';
import { addContact, clearChats, type Harness, harness, ORG_A, outbox, rows, silentLogger } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
  h.people.setPeople(ORG_A, 'call_readers', [{ userId: 'usr_1', email: 'staff@example.test', name: 'Staff' }]);
});

const payloads = async (type: string) => (await outbox(database, type)).map((row) => row.payload);

let asked = 0;
async function handOff(token: string, fields: Record<string, unknown> = {}) {
  asked += 1;
  const res = await h.request('POST', '/chat/v1/requests', {
    token,
    body: { id: `q_${asked}`, kind: 'message', name: 'Ana', phone: '(416) 555-0100', text: 'Call me', ...fields },
  });
  expect(res.status).toBe(201);
}

describe('a conversation on the website', () => {
  it('starts with chat.conversation.started.v1, its visitor known by the conversation', async () => {
    const widget = await h.widget();
    const session = await h.start(widget.key, { language: 'fr' });
    const [row] = await outbox(database, CHAT_EVENTS.conversationStarted);
    expect(row).toMatchObject({
      org_id: ORG_A,
      aggregate_type: 'chat_conversation',
      aggregate_id: session.conversation_id,
      aggregate_version: '1',
      published_at: null,
    });
    expect(row?.payload).toEqual({
      org_id: ORG_A,
      conversation_id: session.conversation_id,
      channel: 'web',
      widget_id: widget.id,
      contact_id: null,
      visitor: { kind: 'chat_visitor', value_norm: session.conversation_id },
      identities: [{ kind: 'chat_visitor', value_norm: session.conversation_id }],
      visitor_name: null,
      language: 'en',
      answering: 'agent',
      staff_at: null,
      waiting_since: null,
      message_count: 0,
      last_message_at: h.clock.now().toISOString(),
      occurred_at: h.clock.now().toISOString(),
      version: 1,
    });
  });

  it('emits chat.chat_message.created.v1 for the question and the answer, with a preview of 280 characters', async () => {
    const session = await h.start((await h.widget()).key);
    const long = `Do you sell gift cards? ${'x'.repeat(400)}`;
    await h.say(session, long);
    const created = await outbox(database, CHAT_EVENTS.messageCreated);
    expect(created.map((row) => [row.aggregate_type, row.payload.seq, row.payload.sender])).toEqual([
      ['chat_message', 1, 'visitor'],
      ['chat_message', 2, 'ai'],
    ]);
    const [question, answer] = await rows(database, 'chat.messages');
    expect(created[0]?.payload).toEqual({
      org_id: ORG_A,
      conversation_id: session.conversation_id,
      channel: 'web',
      contact_id: null,
      visitor: { kind: 'chat_visitor', value_norm: session.conversation_id },
      identities: [{ kind: 'chat_visitor', value_norm: session.conversation_id }],
      message_id: question?.id,
      seq: 1,
      sender: 'visitor',
      answered_by: null,
      author_id: null,
      text_preview: long.slice(0, PREVIEW_CHARS),
      delivery: null,
      occurred_at: h.clock.now().toISOString(),
      version: 1,
    });
    expect(created[1]?.payload).toMatchObject({ message_id: answer?.id, answered_by: 'ai' });
    expect(preview('é'.repeat(300))).toHaveLength(PREVIEW_CHARS);
    expect(preview('😀'.repeat(300))).toBe('😀'.repeat(PREVIEW_CHARS));
  });

  it('emits a hand-off, the details the visitor gave, and the contact they look like', async () => {
    await addContact(database, ORG_A, 'con_ana', [{ kind: 'phone', value: '+14165550100' }]);
    const session = await h.start((await h.widget()).key);
    await handOff(session.session_token, { email: 'Ana@Example.test' });
    const [handoff] = await rows(database, 'chat.handoff_requests');
    const [requested] = await outbox(database, CHAT_EVENTS.handoffRequested);
    expect(requested).toMatchObject({ aggregate_type: 'chat_handoff', aggregate_id: handoff?.id });
    expect(requested?.payload).toEqual({
      org_id: ORG_A,
      conversation_id: session.conversation_id,
      channel: 'web',
      contact_id: 'con_ana',
      visitor: { kind: 'phone', value_norm: '+14165550100' },
      identities: [
        { kind: 'phone', value_norm: '+14165550100' },
        { kind: 'email', value_norm: 'ana@example.test' },
        { kind: 'chat_visitor', value_norm: session.conversation_id },
      ],
      handoff_id: handoff?.id,
      name: 'Ana',
      phone: '+14165550100',
      email: 'Ana@Example.test',
      text_preview: 'Call me',
      urgent: false,
      handled: false,
      handled_at: null,
      handled_by: null,
      occurred_at: h.clock.now().toISOString(),
      version: 1,
    });
    const [updated] = await payloads(CHAT_EVENTS.conversationUpdated);
    expect(updated).toMatchObject({
      contact_id: 'con_ana',
      visitor_name: 'Ana',
      waiting_since: h.clock.now().toISOString(),
      version: 2,
    });
    expect((await payloads(CHAT_EVENTS.messageCreated)).map((one) => one.sender)).toEqual(['visitor', 'ai']);
    // The public message.created goes into chat.outbox through the sink, as the sink's own (a fake here).
    expect(h.events.ofType('message.created')).toHaveLength(1);
  });

  it('emits chat.handoff.handled.v1 when the team settles it, and again when it opens it', async () => {
    const session = await h.start((await h.widget()).key);
    await handOff(session.session_token);
    const [handoff] = await rows(database, 'chat.handoff_requests');
    const id = handoff?.id ?? '';
    const settle = (handled: boolean) =>
      withOrg(database.db, ORG_A, (tx) => setHandoffHandled(tx, id, { handled, by: 'usr_sam', now: h.clock.now() }));
    expect((await settle(true)).handled_by).toBe('usr_sam');
    expect(await settle(true)).toMatchObject({ handled_by: 'usr_sam' });
    await settle(false);
    expect(
      (await outbox(database, CHAT_EVENTS.handoffHandled)).map((row) => [
        row.aggregate_version,
        row.payload.handled,
        row.payload.handled_by,
      ]),
    ).toEqual([
      ['2', true, 'usr_sam'],
      ['3', false, null],
    ]);
    await expect(
      withOrg(database.db, ORG_A, (tx) =>
        setHandoffHandled(tx, 'msg_none', { handled: true, by: null, now: new Date() }),
      ),
    ).rejects.toThrow('No message');
  });

  it('emits chat.conversation.updated.v1 when the team takes over, replies and hands back', async () => {
    const session = await h.start((await h.widget()).key);
    await h.say(session, 'Do you sell gift cards?');
    const path = `/v1/chat/conversations/${session.conversation_id}`;
    await h.as(ORG_A, 'PATCH', path, { answering: 'staff' });
    await h.as(ORG_A, 'POST', `${path}/messages`, { text: 'Hi, this is Sam.' });
    await h.as(ORG_A, 'PATCH', path, { answering: 'agent' });
    expect((await payloads(CHAT_EVENTS.conversationUpdated)).map((one) => one.answering)).toEqual([
      'staff',
      'staff',
      'agent',
    ]);
    const staff = (await payloads(CHAT_EVENTS.messageCreated)).at(-1);
    expect(staff).toMatchObject({ sender: 'staff', author_id: `usr_${ORG_A}`, text_preview: 'Hi, this is Sam.' });
  });

  it('emits chat.conversation.deleted.v1 when it is erased, or its time is up', async () => {
    const widget = await h.widget();
    const erased = await h.start(widget.key);
    await h.say(erased, 'Do you sell gift cards?');
    const old = await h.start(widget.key);
    await h.say(old, 'Do you sell gift cards?');
    expect((await h.as(ORG_A, 'DELETE', `/v1/chat/conversations/${erased.conversation_id}`)).status).toBe(204);
    const before = (await rows(database, 'chat.conversations')).find((row) => row.id === old.conversation_id);
    h.clock.advance(91 * 86_400_000);
    await purgeChats(database.db, { now: h.clock.now(), logger: silentLogger });
    const deleted = await outbox(database, CHAT_EVENTS.conversationDeleted);
    expect(deleted.map((row) => [row.org_id, row.aggregate_id, row.payload.conversation_id])).toEqual([
      [ORG_A, erased.conversation_id, erased.conversation_id],
      [ORG_A, old.conversation_id, old.conversation_id],
    ]);
    // Newer than the conversation's last version, so the inbox drops nothing after it.
    expect(deleted[1]?.payload).toMatchObject({
      channel: 'web',
      contact_id: null,
      version: Number(before?.version) + 1,
    });
  });
  it('emits chat.handoff.deleted.v1 for each hand-off that goes with its conversation, before the conversation', async () => {
    const widget = await h.widget();
    const erased = await h.start(widget.key);
    await handOff(erased.session_token);
    const old = await h.start(widget.key);
    await handOff(old.session_token, { email: 'ana@example.test' });
    const kept = await rows(database, 'chat.handoff_requests');
    const version = (conversationId: string) =>
      Number(kept.find((row) => row.conversation_id === conversationId)?.version) + 1;
    expect((await h.as(ORG_A, 'DELETE', `/v1/chat/conversations/${erased.conversation_id}`)).status).toBe(204);
    h.clock.advance(91 * 86_400_000);
    await purgeChats(database.db, { now: h.clock.now(), logger: silentLogger });
    expect(await rows(database, 'chat.handoff_requests')).toEqual([]);
    const gone = await outbox(database, CHAT_EVENTS.handoffDeleted, CHAT_EVENTS.conversationDeleted);
    expect(gone.map((row) => [row.type, row.payload.conversation_id])).toEqual([
      [CHAT_EVENTS.handoffDeleted, erased.conversation_id],
      [CHAT_EVENTS.conversationDeleted, erased.conversation_id],
      [CHAT_EVENTS.handoffDeleted, old.conversation_id],
      [CHAT_EVENTS.conversationDeleted, old.conversation_id],
    ]);
    // One past the hand-off's last version, so it is newer than any event about it.
    expect(gone[0]?.aggregate_version).toBe(String(version(erased.conversation_id)));
    expect(gone[2]).toMatchObject({ org_id: ORG_A, aggregate_type: 'chat_handoff' });
    expect(gone[2]?.payload).toMatchObject({
      handoff_id: kept.find((row) => row.conversation_id === old.conversation_id)?.id,
      email: 'ana@example.test',
      handled: false,
      version: version(old.conversation_id),
    });
  });
});

describe('a conversation in a messaging app', () => {
  it('starts with the account the person writes from, and emits each delivery', async () => {
    const account = h.app.addAccount('key_maple', 'maple').id;
    const widget = await h.widget();
    const made = await h.as(ORG_A, 'POST', '/v1/chat/channels', {
      kind: 'telegram',
      widget_id: widget.id,
      key: 'key_maple',
    });
    expect(made.status).toBe(201);
    await addContact(database, ORG_A, 'con_tg', [{ kind: 'telegram', value: 'person_ana' }]);
    const request = h.app.message(account, { conversation: 'person_ana', name: 'Ana Roy', text: 'Hello' });
    expect((await h.send(new URL(request.url).pathname, request.headers, request.body)).status).toBe(200);
    const [started] = await payloads(CHAT_EVENTS.conversationStarted);
    expect(started).toMatchObject({
      channel: 'telegram',
      contact_id: 'con_tg',
      visitor: { kind: 'telegram', value_norm: 'person_ana' },
      visitor_name: 'Ana Roy',
    });
    // The greeting, and what Ana wrote.
    expect((await payloads(CHAT_EVENTS.messageCreated)).map((one) => [one.sender, one.delivery])).toEqual([
      ['ai', 'waiting'],
      ['visitor', null],
    ]);
    for (const job of h.jobs.splice(0).filter((one) => one.name === 'chat.app')) {
      await runAppChat(h.services, appChatJob.data.parse(job.data));
    }
    const delivered = await outbox(database, CHAT_EVENTS.messageUpdated);
    expect(delivered.map((row) => [row.payload.sender, row.payload.delivery, row.aggregate_version])).toEqual([
      ['ai', 'sent', '2'],
      ['ai', 'sent', '2'],
    ]);
    expect((await payloads(CHAT_EVENTS.messageCreated)).at(-1)).toMatchObject({ sender: 'ai', delivery: 'waiting' });
  });
});
