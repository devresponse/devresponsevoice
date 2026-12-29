// The module events this package writes (db/README.md "Events"; the calls baseline's header): a
// message taken on a call emits calls.callback.requested.v1 and the public `message.created`; marking
// it handled, calls.callback.handled.v1; a safety-net voicemail, calls.voicemail.received.v1 and,
// handled, calls.voicemail.handled.v1; a chat visitor's message is the chat module's hand-off, with
// chat.handoff.requested.v1 and chat.handoff.handled.v1 in the chat module's outbox. Each event is
// in its module's outbox in the same transaction as the row, and gone with it on a rollback.

import type { CallContext, OrgTransaction } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { setMessageStatus } from '../src/message-api.ts';
import { clearMessages, ensureOrg, type Harness, harness, startCall, startConversation } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_messages_events';
const CALLER = '+15145550193';

let h: Harness;

function inOrg<T>(work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrg(database.db, ORG, work);
}

async function outbox(module: 'calls' | 'chat', aggregateId: string) {
  return inOrg((tx) =>
    inModule(tx, module, (db) =>
      db
        .selectFrom(`${module}.outbox` as 'calls.outbox')
        .select(['type', 'aggregate_type', 'aggregate_version', 'payload'])
        .where('aggregate_id', '=', aggregateId)
        .orderBy('id')
        .execute(),
    ),
  );
}

function handle(id: string, handled: boolean) {
  return inOrg((tx) =>
    inModule(tx, 'calls', () => setMessageStatus(tx, id, handled ? 'handled' : 'new', h.clock.now())),
  );
}

async function call(callId: string): Promise<CallContext> {
  const ctx: CallContext = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId,
    direction: 'inbound',
    taskId: null,
    phone: CALLER,
    keypad: true,
  };
  await startCall(database, ctx);
  return ctx;
}

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  await ensureOrg(database, ORG);
  h = harness();
});

describe('calls messages events', () => {
  it('a message taken on a call: calls.callback.requested.v1, message.created, then calls.callback.handled.v1', async () => {
    const ctx = await call('call_events_1');
    const output = await inOrg((tx) => h.messages.takeMessage(tx, ctx, { body: 'Call me.', urgent: true }));
    const requested = await outbox('calls', output.message_id);
    expect(requested.map((event) => [event.type, event.aggregate_type])).toEqual([
      ['calls.callback.requested.v1', 'callback_request'],
    ]);
    expect(requested[0]?.payload).toMatchObject({
      message_id: output.message_id,
      call_id: ctx.callId,
      urgent: true,
      callback: output.callback,
      callback_task_id: output.callback_task_id,
    });
    expect(h.events.forOrg(ORG).map((event) => event.type)).toEqual(['message.created']);

    await handle(output.message_id, true);
    const after = await outbox('calls', output.message_id);
    expect(after.map((event) => event.type)).toEqual(['calls.callback.requested.v1', 'calls.callback.handled.v1']);
    expect(after[1]?.payload).toMatchObject({ message_id: output.message_id, call_id: ctx.callId });
    expect(typeof (after[1]?.payload as { handled_at?: unknown } | undefined)?.handled_at).toBe('string');
    await handle(output.message_id, false);
    const reopened = await outbox('calls', output.message_id);
    expect(reopened[2]).toMatchObject({ type: 'calls.callback.handled.v1', payload: { handled_at: null } });
  });

  it('a safety-net voicemail: calls.voicemail.received.v1, then calls.voicemail.handled.v1', async () => {
    const voicemail = await inOrg((tx) =>
      h.messages.recordVoicemail(tx, { from: CALLER, receivedAt: h.clock.now(), durationSeconds: 12 }),
    );
    await handle(voicemail.id, true);
    const events = await outbox('calls', voicemail.id);
    expect(events.map((event) => [event.type, event.aggregate_type])).toEqual([
      ['calls.voicemail.received.v1', 'voicemail'],
      ['calls.voicemail.handled.v1', 'voicemail'],
    ]);
    expect(events[1]?.payload).toMatchObject({ voicemail_id: voicemail.id, source: 'safety_net' });
  });

  it("a chat visitor's message: chat.handoff.requested.v1 and chat.handoff.handled.v1, in the chat module's outbox", async () => {
    await startConversation(database, ORG, 'chc_events');
    const message = await inOrg((tx) =>
      h.messages.recordChatMessage(tx, {
        conversationId: 'chc_events',
        name: 'Visitor',
        phone: CALLER,
        email: null,
        body: 'Please call me back.',
      }),
    );
    await handle(message.id, true);
    const events = await outbox('chat', message.id);
    expect(events.map((event) => [event.type, event.aggregate_type, event.aggregate_version])).toEqual([
      ['chat.handoff.requested.v1', 'chat_handoff', '1'],
      ['chat.handoff.handled.v1', 'chat_handoff', '2'],
    ]);
    // The chat module's own payload: the conversation and the visitor's words, cut to a preview.
    expect(events[0]?.payload).toMatchObject({
      org_id: ORG,
      conversation_id: 'chc_events',
      handoff_id: message.id,
      name: 'Visitor',
      phone: CALLER,
      text_preview: 'Please call me back.',
      handled: false,
      handled_at: null,
      version: 1,
    });
    expect(events[1]?.payload).toMatchObject({ handled: true, version: 2 });
    expect(await outbox('calls', message.id)).toEqual([]);
    expect(h.events.forOrg(ORG).map((event) => event.type)).toEqual(['message.created']);
  });

  it('an event rolled back with its message leaves neither', async () => {
    const ctx = await call('call_events_2');
    let id = '';
    await expect(
      inOrg(async (tx) => {
        id = (await h.messages.takeMessage(tx, ctx, { body: 'Gone.' })).message_id;
        throw new Error('the call failed after the message');
      }),
    ).rejects.toThrow('the call failed after the message');
    expect(await outbox('calls', id)).toEqual([]);
  });
});
