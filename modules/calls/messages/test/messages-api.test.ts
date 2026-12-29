// `/v1/messages` (10.4 "Messages"): newest first, the status and urgency filters, paging, marking a
// message handled or new again with If-Match, acting as the organization (Q242), and another
// organization's messages (12). The list merges messages taken on calls (`calls.callback_requests`),
// safety-net voicemails (`calls.voicemails`) and the chat module's hand-offs (`chat.handoff_requests`).

import type { CallContext } from '@devresponse/voice-contracts';
import { encodeCursor } from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
import { clearMessages, type Harness, harness, startCall, startConversation } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_messages_api_a';
const OTHER = 'org_messages_api_b';

let h: Harness;
let api: TestApi;

function callOf(orgId: string, callId: string): CallContext {
  return {
    orgId,
    agentId: `agt_${orgId}`,
    callId,
    direction: 'inbound',
    taskId: null,
    phone: '+15145550171',
    keypad: true,
  };
}

async function take(orgId: string, body: string, urgent = false): Promise<string> {
  const ctx = callOf(orgId, `call_${orgId}`);
  await startCall(database, ctx);
  const output = await withOrg(database.db, orgId, (tx) => h.messages.takeMessage(tx, ctx, { body, urgent }));
  h.clock.advance(60_000);
  return output.message_id;
}

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  h = harness();
  const now = h.clock.now();
  api = testApi(servicesFor(database, h), {
    manager: caller(['voice.calls.manage', 'voice.calls.read'], ORG, now),
    reader: caller(['voice.calls.read'], ORG, now),
    other: caller(['voice.calls.manage', 'voice.calls.read'], OTHER, now),
    operator: caller(['voice.ops.manage', 'voice.ops.read'], OPERATOR, now),
  });
});

describe('/v1/messages', () => {
  it('lists newest first, as the API answers a message', async () => {
    const first = await take(ORG, 'First.');
    const second = await take(ORG, 'Second.', true);
    const res = await api.call('GET', '/v1/messages', 'reader');
    expect(res.status).toBe(200);
    expect(res.body.items.map((m: { id: string }) => m.id)).toEqual([second, first]);
    expect(res.body.items[0]).toMatchObject({
      id: second,
      call_id: `call_${ORG}`,
      from: '+15145550171',
      name: null,
      callback_number: '+15145550171',
      body: 'Second.',
      urgent: true,
      callback: 'not_requested',
      callback_task_id: null,
      status: 'new',
    });
    expect(res.body.next_cursor).toBeNull();
  });

  it('filters by status and urgency, and pages without skipping or repeating', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await take(ORG, `Message ${i}.`, i % 2 === 0));
    const urgent = await api.call('GET', '/v1/messages?urgent=true', 'reader');
    expect(urgent.body.items.map((m: { id: string }) => m.id)).toEqual([ids[4], ids[2], ids[0]]);
    const notUrgent = await api.call('GET', '/v1/messages?urgent=false', 'reader');
    expect(notUrgent.body.items.map((m: { id: string }) => m.id)).toEqual([ids[3], ids[1]]);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const path: string = `/v1/messages?limit=2${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const page = await api.call('GET', path, 'reader');
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((m: { id: string }) => m.id));
      cursor = page.body.next_cursor;
    } while (cursor !== null);
    expect(seen).toEqual([...ids].reverse());

    const target = ids[1] as string;
    const listed = await api.call('GET', '/v1/messages?status=new', 'reader');
    expect(listed.body.items).toHaveLength(5);
    const same = await api.call('PATCH', `/v1/messages/${target}`, 'manager', { status: 'new' });
    expect(same.status).toBe(200);
    expect(same.body.status).toBe('new');
    const handled = await api.call(
      'PATCH',
      `/v1/messages/${target}`,
      'manager',
      { status: 'handled' },
      {
        'if-match': same.etag ?? '',
      },
    );
    expect(handled.status).toBe(200);
    expect(handled.body.status).toBe('handled');
    const handledList = await api.call('GET', '/v1/messages?status=handled', 'reader');
    expect(handledList.body.items.map((m: { id: string }) => m.id)).toEqual([target]);
    expect((await api.call('GET', '/v1/messages?status=new', 'reader')).body.items).toHaveLength(4);
  });

  it('marks a message handled and new again, refusing a stale If-Match', async () => {
    const id = await take(ORG, 'Call me.');
    const first = await api.call('PATCH', `/v1/messages/${id}`, 'manager', { status: 'handled' });
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('handled');
    const etag = first.etag;
    expect(etag).not.toBeNull();
    const again = await api.call(
      'PATCH',
      `/v1/messages/${id}`,
      'manager',
      { status: 'new' },
      { 'if-match': etag ?? '' },
    );
    expect(again.status).toBe(200);
    expect(again.body.status).toBe('new');
    const stale = await api.call(
      'PATCH',
      `/v1/messages/${id}`,
      'manager',
      { status: 'handled' },
      { 'if-match': etag ?? '' },
    );
    expect(stale.status).toBe(412);
  });

  it('a reader may list but not change; unknown messages are 404', async () => {
    const id = await take(ORG, 'Hello.');
    expect((await api.call('PATCH', `/v1/messages/${id}`, 'reader', { status: 'handled' })).status).toBe(403);
    expect((await api.call('PATCH', '/v1/messages/msg_missing', 'manager', { status: 'handled' })).status).toBe(404);
    expect((await api.call('GET', '/v1/messages?cursor=nonsense', 'reader')).status).toBe(422);
  });

  it('staff acting as the organization read and handle its messages (Q242)', async () => {
    const id = await take(ORG, 'Hello.');
    const actAs = { 'dr-act-as': ORG };
    const listed = await api.call('GET', '/v1/messages', 'operator', undefined, actAs);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((m: { id: string }) => m.id)).toEqual([id]);
    const handled = await api.call('PATCH', `/v1/messages/${id}`, 'operator', { status: 'handled' }, actAs);
    expect(handled.status).toBe(200);
  });

  it('another organization neither lists nor changes the messages (12)', async () => {
    const id = await take(ORG, 'For A only.');
    await take(OTHER, 'For B only.');
    const listed = await api.call('GET', '/v1/messages', 'other');
    expect(listed.body.items.map((m: { body: string }) => m.body)).toEqual(['For B only.']);
    expect((await api.call('PATCH', `/v1/messages/${id}`, 'other', { status: 'handled' })).status).toBe(404);
  });

  it('refuses a cursor whose date or time the calendar lacks with a 422', async () => {
    for (const at of ['2026-02-30T00:00:00.000000Z', '2026-12-07T25:00:00.000000Z']) {
      const cursor = encodeCursor({ c: at, id: 'x' });
      expect((await api.call('GET', `/v1/messages?cursor=${cursor}`, 'reader')).status).toBe(422);
    }
  });

  it('lists calls, safety-net voicemails and chat hand-offs together, pages across them, and handles each', async () => {
    const call = await take(ORG, 'From a call.');
    const voicemail = (
      await withOrg(database.db, ORG, (tx) =>
        h.messages.recordVoicemail(tx, { from: '+15145550172', receivedAt: h.clock.now(), durationSeconds: 7 }),
      )
    ).id;
    h.clock.advance(60_000);
    await startConversation(database, ORG, 'chc_messages_api');
    const chat = (
      await withOrg(database.db, ORG, (tx) =>
        h.messages.recordChatMessage(tx, {
          conversationId: 'chc_messages_api',
          name: 'Visitor',
          phone: null,
          email: 'visitor@example.test',
          body: 'From the chat.',
        }),
      )
    ).id;

    const all = await api.call('GET', '/v1/messages', 'reader');
    expect(all.body.items.map((m: { id: string; source: string }) => [m.id, m.source])).toEqual([
      [chat, 'chat'],
      [voicemail, 'voicemail'],
      [call, 'call'],
    ]);
    const first = await api.call('GET', '/v1/messages?limit=2', 'reader');
    expect(first.body.items.map((m: { id: string }) => m.id)).toEqual([chat, voicemail]);
    const second = await api.call('GET', `/v1/messages?limit=2&cursor=${first.body.next_cursor}`, 'reader');
    expect(second.body.items.map((m: { id: string }) => m.id)).toEqual([call]);
    expect(second.body.next_cursor).toBeNull();

    for (const id of [call, voicemail, chat]) {
      const handled = await api.call('PATCH', `/v1/messages/${id}`, 'manager', { status: 'handled' });
      expect(handled.status).toBe(200);
      expect(handled.body.status).toBe('handled');
    }
    const fresh = await api.call('GET', '/v1/messages?status=new', 'reader');
    expect(fresh.body.items).toEqual([]);
    const done = await api.call('GET', '/v1/messages?status=handled', 'reader');
    expect(done.body.items).toHaveLength(3);
    // Another organization's hand-off and voicemail don't exist for this one.
    expect((await api.call('PATCH', `/v1/messages/${chat}`, 'other', { status: 'new' })).status).toBe(404);
    expect((await api.call('PATCH', `/v1/messages/${voicemail}`, 'other', { status: 'new' })).status).toBe(404);
  });
});
