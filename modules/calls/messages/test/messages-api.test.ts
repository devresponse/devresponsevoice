// `/v1/messages` (10.4 "Messages"): newest first, the status and urgency filters, paging, marking a
// message handled or new again with If-Match, acting as the organization (Q242), and another
// organization's messages (12).

import type { CallContext } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
import { clearAppointments, type Harness, harness, startCall } from './helpers.ts';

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
  await clearAppointments(database);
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
});
