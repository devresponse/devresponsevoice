// A unified-inbox conversation marked done (src/consumers.ts, calls_inbox_closed): the messages still
// waiting in it are marked handled, as PATCH /v1/messages/{id} marks them, with their handled events.

import type { Services } from '@devresponse/voice-api-kit';
import type { CallContext, OrgTransaction } from '@devresponse/voice-contracts';
import { FakeAdapterLookup } from '@devresponse/voice-contracts/fakes';
import { emit, FakeNotifications, inModule, withOrg } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { callsInboxClosedConsumer, closedRequestIds, consumers } from '../src/consumers.ts';
import { scoped } from '../src/db.ts';
import { requireMessage } from '../src/message-api.ts';
import {
  clearMessages,
  ensureOrg,
  type Harness,
  harness,
  silentLogger,
  startCall,
  startConversation,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_messages_inbox';
const CALLER = '+15145550194';
let h: Harness;
let n = 0;

function inOrg<T>(work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrg(database.db, ORG, work);
}

function jobContext(): JobContext<unknown> {
  const services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: { send: sendNothing() },
    now: h.clock.now,
    logger: silentLogger,
    domains: {},
  } as unknown as Services;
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
    services,
  };
}

async function close(requests: Array<{ source_module: string; source_id: string; kind: string }>): Promise<void> {
  await inOrg((tx) =>
    inModule(tx, 'inbox', () =>
      emit(tx, {
        type: 'inbox.conversation.closed.v1',
        aggregateType: 'inbox_conversation',
        aggregateId: `icv_${n}`,
        aggregateVersion: 2,
        payload: { conversation_id: `icv_${n}`, status: 'done', closed_by: 'usr_ann', requests },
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

const outbox = (module: 'calls' | 'chat', aggregateId: string) =>
  inOrg((tx) =>
    inModule(tx, module, (db) =>
      db
        .selectFrom(`${module}.outbox` as 'calls.outbox')
        .select(['type', 'payload'])
        .where('aggregate_id', '=', aggregateId)
        .orderBy('id')
        .execute(),
    ),
  );

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  await ensureOrg(database, ORG);
  h = harness();
  n += 1;
});

describe('the calls_inbox_closed consumer', () => {
  it('takes the inbox’s closed conversations, as the calls module', () => {
    expect(callsInboxClosedConsumer).toMatchObject({ consumer: 'calls_inbox_closed', module: 'calls' });
    expect(
      closedRequestIds({
        requests: [{ source_module: 'sms', source_id: 'x' }, 'junk', { source_module: 'calls', source_id: 'msg_1' }],
      }),
    ).toEqual(['msg_1']);
  });

  it('marks a message, a voicemail and a chat request handled, once, and skips what is gone', async () => {
    const ctx: CallContext = {
      orgId: ORG,
      agentId: `agt_${ORG}`,
      callId: `call_inbox_${n}`,
      direction: 'inbound',
      taskId: null,
      phone: CALLER,
      keypad: true,
    };
    await startCall(database, ctx);
    const message = await inOrg((tx) => h.messages.takeMessage(tx, ctx, { body: 'Call me.', urgent: false }));
    const voicemail = await inOrg((tx) =>
      h.messages.recordVoicemail(tx, { from: CALLER, receivedAt: h.clock.now(), durationSeconds: 9 }),
    );
    await startConversation(database, ORG, `chc_inbox_${n}`);
    const handoff = await inOrg((tx) =>
      h.messages.recordChatMessage(tx, {
        conversationId: `chc_inbox_${n}`,
        name: 'Ana',
        phone: CALLER,
        email: null,
        body: 'Call me',
      }),
    );
    await close([
      { source_module: 'calls', source_id: message.message_id, kind: 'callback' },
      { source_module: 'calls', source_id: voicemail.id, kind: 'voicemail' },
      { source_module: 'chat', source_id: handoff.id, kind: 'handoff' },
      { source_module: 'calls', source_id: 'msg_gone', kind: 'callback' },
    ]);
    for (const id of [message.message_id, voicemail.id, handoff.id]) {
      const found = await inOrg((tx) => scoped(tx, () => requireMessage(tx, id)));
      expect(found.status).toBe('handled');
    }
    expect((await outbox('calls', message.message_id)).map((e) => e.type)).toEqual([
      'calls.callback.requested.v1',
      'calls.callback.handled.v1',
    ]);
    expect((await outbox('chat', handoff.id)).map((e) => e.type)).toEqual([
      'chat.handoff.requested.v1',
      'chat.handoff.handled.v1',
    ]);

    // Closed again (reopened and done once more): nothing new for what is handled already.
    await close([{ source_module: 'calls', source_id: message.message_id, kind: 'callback' }]);
    expect(await outbox('calls', message.message_id)).toHaveLength(2);
  });
});
