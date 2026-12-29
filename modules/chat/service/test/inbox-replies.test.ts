// The team's chat replies from the unified inbox (src/consumers.ts, chat_inbox_replies): an
// inbox.reply.requested.v1 for a chat goes out as a staff reply; one the chat can't take any more comes
// back as chat.reply.failed.v1.

import { emit, inModule, withOrg } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { chatInboxRepliesConsumer, consumers } from '../src/consumers.ts';
import { clearChats, type Harness, harness, ORG_A, outbox, rows, silentLogger } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;
let n = 0;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
  n += 1;
});

function jobContext(): JobContext<unknown> {
  return {
    id: 'job_1',
    name: 'events.relay',
    data: {},
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger: silentLogger,
    db: database.db,
    send: sendNothing(),
    services: h.services,
  };
}

/** Publishes the inbox's event, as the inbox does, and runs the relay with chat's consumers. */
async function requestReply(fields: Record<string, unknown>): Promise<void> {
  const replyId = `irp_${n}`;
  await withOrg(database.db, ORG_A, (tx) =>
    inModule(tx, 'inbox', () =>
      emit(tx, {
        type: 'inbox.reply.requested.v1',
        aggregateType: 'inbox_reply',
        aggregateId: replyId,
        aggregateVersion: 1,
        payload: {
          reply_id: replyId,
          conversation_id: `icv_${n}`,
          channel: 'chat',
          source_module: 'chat',
          contact_id: null,
          to: null,
          subject: null,
          body_text: 'We are open until 6.',
          author_id: 'usr_ann',
          author_name: null,
          requested_at: h.clock.now().toISOString(),
          ...fields,
        },
      }),
    ),
  );
  await untilRelayable(database);
  const result = await relayOnce({
    db: database.db,
    consumers,
    job: jobContext(),
    failures: new Map(),
    modules: ['inbox'],
  });
  expect(result.held).toEqual([]);
}

describe('the chat_inbox_replies consumer', () => {
  it('takes the inbox’s reply requests, as the chat module', () => {
    expect(chatInboxRepliesConsumer).toMatchObject({ consumer: 'chat_inbox_replies', module: 'chat' });
    expect([...chatInboxRepliesConsumer.patterns]).toEqual(['inbox.reply.requested.v1']);
  });

  it('sends the reply as the team, once', async () => {
    const session = await h.start((await h.widget(ORG_A)).key);
    await requestReply({ source_thread_id: session.conversation_id });
    // The relay applies an event once per consumer, whatever runs again.
    await untilRelayable(database);
    await relayOnce({ db: database.db, consumers, job: jobContext(), failures: new Map(), modules: ['inbox'] });
    const staff = (await rows(database, 'chat.messages')).filter(
      (row) => row.conversation_id === session.conversation_id && row.sender === 'staff',
    );
    expect(staff).toHaveLength(1);
    expect(staff[0]).toMatchObject({ text: 'We are open until 6.' });
    expect((await h.messages(session)).some((one) => one.text === 'We are open until 6.')).toBe(true);
  });

  it('leaves the other channels’ replies to them', async () => {
    const session = await h.start((await h.widget(ORG_A)).key);
    await requestReply({ source_thread_id: session.conversation_id, channel: 'sms', source_module: 'sms' });
    const staff = (await rows(database, 'chat.messages')).filter((row) => row.sender === 'staff');
    expect(staff).toEqual([]);
  });

  it('says so when the chat can no longer take a reply', async () => {
    const session = await h.start((await h.widget(ORG_A)).key);
    h.clock.advance(400 * 86_400_000);
    await requestReply({ source_thread_id: session.conversation_id });
    const [failed] = await outbox(database, 'chat.reply.failed.v1');
    expect(failed?.payload).toMatchObject({
      reply_id: `irp_${n}`,
      conversation_id: `icv_${n}`,
      chat_conversation_id: session.conversation_id,
      code: 'conflict',
    });
    await requestReply({ source_thread_id: 'chc_gone', reply_id: `irp_${n}_gone` });
    expect((await outbox(database, 'chat.reply.failed.v1')).at(-1)?.payload).toMatchObject({ code: 'not_found' });
  });
});
