// The /v1/inbox routes (src/routes.ts): scopes, the list with its filters, cursors and saved views, one
// conversation with its items, status, snooze and assignee with their events, notes, read state,
// labels, saved views, replies, and another organization's conversations staying out of reach.

import type { OrgId } from '@devresponse/voice-contracts';
import { FakeBillingLimits, FakePeopleDirectory } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { caller, type TestApi, testApi } from './api-harness.ts';
import {
  addAgent,
  addCall,
  addCallback,
  addContact,
  asModule,
  chatMessage,
  clearAll,
  clock,
  conversations,
  deliver,
  emailMessage,
  inboxOutbox,
  items,
  minutes,
  ORG_A,
  ORG_B,
  servicesFor,
  smsMessage,
} from './helpers.ts';

const database = useTestDatabase();
const people = new FakePeopleDirectory({ now: () => clock.now() });
let api: TestApi;

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
  await addAgent(database, ORG_A, 'agt_1');
  const services = servicesFor(database);
  services.domains.people = people;
  api = testApi(services, {
    manager: caller(['voice.calls.manage', 'voice.calls.read'], ORG_A, 'usr_ann'),
    colleague: caller(['voice.calls.manage', 'voice.calls.read'], ORG_A, 'usr_bob'),
    reader: caller(['voice.calls.read'], ORG_A, 'usr_rae'),
    other: caller(['voice.calls.manage', 'voice.calls.read'], ORG_B, 'usr_oz'),
    nobody: caller([], ORG_A, 'usr_none'),
  });
});

let n = 0;
beforeEach(async () => {
  await clearAll(database);
  n += 1;
});

const phone = (i = 0) => `+1416888${String(n * 10 + i).padStart(4, '0')}`;
const mail = (i = 0) => `bo${n}_${i}@example.test`;
const id = (prefix: string, i = 0) => `${prefix}_${n}_${i}`;

/** The conversation the one event makes: its ID. */
async function conversationOf(module: 'sms' | 'email', event: Parameters<typeof deliver>[3]): Promise<string> {
  const before = new Set((await conversations(database)).map((c) => c.id));
  await deliver(database, module, ORG_A, event);
  return (await conversations(database)).find((c) => !before.has(c.id))?.id as string;
}

/** An SMS conversation from a number: its ID. */
async function smsConversation(i = 0, at = clock.now(), text = 'Hello'): Promise<string> {
  await deliver(database, 'sms', ORG_A, smsMessage({ id: id('m', i), thread: id('t', i), from: phone(i), at, text }));
  const found = (await conversations(database)).find((c) => c.identity_key === `phone:${phone(i)}`);
  return found?.id as string;
}

describe('scopes', () => {
  it('lets a reader read, and only a manager change', async () => {
    const cid = await smsConversation();
    expect((await api.call('GET', '/v1/inbox/conversations', 'reader')).status).toBe(200);
    expect((await api.call('GET', `/v1/inbox/conversations/${cid}`, 'reader')).status).toBe(200);
    expect((await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'reader', { status: 'done' })).status).toBe(403);
    expect((await api.call('POST', `/v1/inbox/conversations/${cid}/notes`, 'reader', { body: 'x' })).status).toBe(403);
    expect((await api.call('GET', '/v1/inbox/conversations', 'nobody')).status).toBe(403);
    expect((await api.call('POST', '/v1/inbox/labels', 'reader', { name: 'VIP' })).status).toBe(403);
  });
});

describe('GET /v1/inbox/conversations', () => {
  it('lists open conversations newest first, page by page', async () => {
    const t0 = clock.now();
    for (let i = 0; i < 5; i += 1) await smsConversation(i, minutes(i, t0));
    const first = await api.call('GET', '/v1/inbox/conversations?limit=2', 'manager');
    expect(first.status).toBe(200);
    expect(first.body.items.map((c: { identity: string }) => c.identity)).toEqual([
      `phone:${phone(4)}`,
      `phone:${phone(3)}`,
    ]);
    expect(first.body.items[0]).toMatchObject({ status: 'open', needs_action: true, unread: true, channels: ['sms'] });
    const second = await api.call('GET', `/v1/inbox/conversations?limit=2&cursor=${first.body.next_cursor}`, 'manager');
    const third = await api.call('GET', `/v1/inbox/conversations?limit=2&cursor=${second.body.next_cursor}`, 'manager');
    expect(second.body.items.map((c: { identity: string }) => c.identity)).toEqual([
      `phone:${phone(2)}`,
      `phone:${phone(1)}`,
    ]);
    expect(third.body.items.map((c: { identity: string }) => c.identity)).toEqual([`phone:${phone(0)}`]);
    expect(third.body.next_cursor).toBeNull();
    const oldest = await api.call('GET', '/v1/inbox/conversations?sort=oldest&limit=1', 'manager');
    expect(oldest.body.items[0].identity).toBe(`phone:${phone(0)}`);
    expect((await api.call('GET', '/v1/inbox/conversations?cursor=bm90LWEtY3Vyc29y', 'manager')).status).toBe(422);
  });

  it('filters by status, channel, needs_action, assignee, label, unread and words', async () => {
    const t0 = clock.now();
    const sms = await smsConversation(0, t0, 'Need a quote for the roof');
    await deliver(
      database,
      'email',
      ORG_A,
      emailMessage({ id: id('e'), thread: id('et'), from: mail(), at: minutes(1, t0) }),
    );
    const email = (await conversations(database)).find((c) => c.identity_key === `email:${mail()}`)?.id as string;
    await api.call('PATCH', `/v1/inbox/conversations/${email}`, 'manager', { assignee_id: 'usr_ann' });

    const list = async (query: string) =>
      (await api.call('GET', `/v1/inbox/conversations?${query}`, 'manager')).body.items.map(
        (c: { id: string }) => c.id,
      );
    expect(await list('channel=email')).toEqual([email]);
    expect(await list('assignee=me')).toEqual([email]);
    expect(await list('assignee=none')).toEqual([sms]);
    expect(await list('q=roof')).toEqual([sms]);
    expect(await list('needs_action=true')).toEqual([email, sms]);

    await api.call('POST', `/v1/inbox/conversations/${sms}/read`, 'manager', {});
    expect(await list('unread=true')).toEqual([email]);
    expect(await list('unread=false')).toEqual([sms]);

    const label = (await api.call('POST', '/v1/inbox/labels', 'manager', { name: 'Roofing' })).body;
    await api.call('PUT', `/v1/inbox/conversations/${sms}/labels/${label.id}`, 'manager');
    expect(await list(`label_id=${label.id}`)).toEqual([sms]);

    await api.call('PATCH', `/v1/inbox/conversations/${sms}`, 'manager', { status: 'done' });
    expect(await list('')).toEqual([email]);
    expect(await list('status=done')).toEqual([sms]);
    expect(await list('status=open,done')).toEqual([email, sms]);
    expect((await api.call('GET', '/v1/inbox/conversations?status=bogus', 'manager')).status).toBe(422);
  });
});

describe('GET /v1/inbox/conversations/{id}', () => {
  it('gives the latest items oldest first, and a cursor for the earlier ones', async () => {
    const t0 = clock.now();
    for (let i = 0; i < 4; i += 1) {
      await deliver(
        database,
        'sms',
        ORG_A,
        smsMessage({ id: id('m', i), thread: id('t'), from: phone(), at: minutes(i, t0), text: `Text ${i}` }),
      );
    }
    const cid = (await conversations(database))[0]?.id as string;
    const page = await api.call('GET', `/v1/inbox/conversations/${cid}?limit=3`, 'manager');
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ id: cid, item_count: 4 });
    expect(page.body.items.map((i: { preview: string }) => i.preview)).toEqual(['Text 1', 'Text 2', 'Text 3']);
    const older = await api.call(
      'GET',
      `/v1/inbox/conversations/${cid}?limit=3&cursor=${page.body.older_items_cursor}`,
      'manager',
    );
    expect(older.body.items.map((i: { preview: string }) => i.preview)).toEqual(['Text 0']);
    expect(older.body.older_items_cursor).toBeNull();
    expect((await api.call('GET', '/v1/inbox/conversations/icv_nope', 'manager')).status).toBe(404);
  });
});

describe('PATCH /v1/inbox/conversations/{id}', () => {
  it('takes the ETag of the conversation as it was read, with its items, until the conversation changes', async () => {
    const cid = await smsConversation();
    const at = `/v1/inbox/conversations/${cid}`;
    const read = await api.call('GET', at, 'manager');
    const short = await api.call('GET', `${at}?limit=1`, 'manager');
    const snoozed = await api.call(
      'PATCH',
      at,
      'manager',
      { snoozed_until: minutes(60).toISOString() },
      { 'if-match': read.etag as string },
    );
    expect(snoozed.status).toBe(200);
    // Both were read before the change, so neither counts any more.
    for (const etag of [read.etag, short.etag]) {
      const late = await api.call('PATCH', at, 'manager', { status: 'done' }, { 'if-match': etag as string });
      expect(late.status).toBe(412);
    }
    const again = await api.call('GET', `${at}?limit=1`, 'manager');
    const done = await api.call('PATCH', at, 'manager', { status: 'done' }, { 'if-match': again.etag as string });
    expect(done.status).toBe(200);
  });

  it('snoozes, wakes, assigns and closes, each with its event, and checks If-Match', async () => {
    const cid = await smsConversation();
    const until = minutes(60).toISOString();
    const snoozed = await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'manager', { snoozed_until: until });
    expect(snoozed.status).toBe(200);
    expect(snoozed.body).toMatchObject({ status: 'snoozed', snoozed_until: until });
    expect(snoozed.etag).not.toBeNull();
    expect(
      (
        await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'manager', {
          snoozed_until: minutes(-1).toISOString(),
        })
      ).status,
    ).toBe(422);
    expect(
      (await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'manager', { status: 'snoozed', snoozed_until: null }))
        .status,
    ).toBe(422);
    const stale = await api.call(
      'PATCH',
      `/v1/inbox/conversations/${cid}`,
      'manager',
      { assignee_id: 'usr_bob' },
      { 'if-match': '"stale"' },
    );
    expect(stale.status).toBe(412);
    const assigned = await api.call(
      'PATCH',
      `/v1/inbox/conversations/${cid}`,
      'manager',
      { assignee_id: 'usr_bob', snoozed_until: null },
      { 'if-match': snoozed.etag as string },
    );
    expect(assigned.body).toMatchObject({ status: 'open', snoozed_until: null, assignee_id: 'usr_bob' });
    const updates = await inboxOutbox(database, 'inbox.conversation.updated.v1');
    expect(updates.map((e) => e.payload.changed)).toEqual([
      ['status', 'snoozed_until'],
      ['status', 'snoozed_until', 'assignee_id'],
    ]);
    expect(updates[0]?.payload).toMatchObject({ conversation_id: cid, changed_by: 'usr_ann', status: 'snoozed' });

    const done = await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'manager', { status: 'done' });
    expect(done.body.status).toBe('done');
    const [closed] = await inboxOutbox(database, 'inbox.conversation.closed.v1');
    expect(closed?.payload).toMatchObject({ conversation_id: cid, status: 'done', closed_by: 'usr_ann', requests: [] });
  });

  it('lists the waiting requests when a conversation with a message for the team is closed', async () => {
    const callId = await addCall(database, ORG_A, { agentId: 'agt_1', from: phone() });
    const messageId = await addCallback(database, ORG_A, { callId, from: phone() });
    await deliver(database, 'calls', ORG_A, {
      type: 'calls.callback.requested.v1',
      aggregateId: messageId,
      payload: { message_id: messageId, call_id: callId },
    });
    const cid = (await conversations(database))[0]?.id as string;
    await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'manager', { status: 'done' });
    const [closed] = await inboxOutbox(database, 'inbox.conversation.closed.v1');
    expect(closed?.payload.requests).toEqual([{ source_module: 'calls', source_id: messageId, kind: 'callback' }]);
  });

  it('folds another open conversation of the same number into one reopened', async () => {
    const t0 = clock.now();
    const first = await smsConversation(0, t0);
    await api.call('PATCH', `/v1/inbox/conversations/${first}`, 'manager', { status: 'done' });
    await deliver(
      database,
      'sms',
      ORG_A,
      smsMessage({ id: id('m', 9), thread: id('t', 0), from: phone(), at: minutes(5, t0) }),
    );
    expect(await conversations(database)).toHaveLength(2);
    const reopened = await api.call('PATCH', `/v1/inbox/conversations/${first}`, 'manager', { status: 'open' });
    expect(reopened.body).toMatchObject({ status: 'open', item_count: 2 });
    expect((await conversations(database)).map((c) => c.id)).toEqual([first]);
  });
});

describe('person_name', () => {
  const nameOf = async (cid: string, who = 'reader') => {
    const listed = await api.call('GET', '/v1/inbox/conversations', who);
    const found = listed.body.items.find((one: { id: string }) => one.id === cid);
    expect((await api.call('GET', `/v1/inbox/conversations/${cid}`, who)).body.person_name).toBe(found.person_name);
    return found.person_name;
  };

  it("is the contact's name, for someone who may only read calls", async () => {
    const contact = id('con');
    await addContact(database, ORG_A, contact, [{ kind: 'phone', value: phone() }]);
    const cid = await conversationOf(
      'sms',
      smsMessage({ id: id('m'), thread: id('t'), from: phone(), at: clock.now() }),
    );
    expect(await nameOf(cid)).toBeNull();
    await asModule(database, 'core', (trx) =>
      trx.updateTable('core.contacts').set({ display_name: ' Ana Roy ' }).where('id', '=', contact).execute(),
    );
    expect(await nameOf(cid)).toBe('Ana Roy');
  });

  it('is else the name they gave themselves, and null for a bare number', async () => {
    const written = await conversationOf(
      'email',
      emailMessage({ id: id('e'), thread: id('et'), from: mail(), at: clock.now() }),
    );
    expect(await nameOf(written)).toBe('Ana');
    expect(await nameOf(await smsConversation())).toBeNull();
  });

  it('leaves the ETag of a read conversation good for a change', async () => {
    const cid = await conversationOf(
      'email',
      emailMessage({ id: id('e'), thread: id('et'), from: mail(), at: clock.now() }),
    );
    const read = await api.call('GET', `/v1/inbox/conversations/${cid}`, 'manager');
    const changed = await api.call(
      'PATCH',
      `/v1/inbox/conversations/${cid}`,
      'manager',
      { assignee_id: 'usr_bob' },
      { 'if-match': read.etag ?? '' },
    );
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ assignee_id: 'usr_bob', person_name: 'Ana' });
  });
});

describe('GET /v1/inbox/teammates', () => {
  it("names the organization's people who may read calls, and nobody else's", async () => {
    people.setPeople(ORG_A as OrgId, 'owners', [{ userId: 'usr_boss', email: 'boss@a.test', name: 'Boss' }]);
    people.setPeople(ORG_A as OrgId, 'call_readers', [
      { userId: 'usr_ann', email: 'ann@a.test', name: 'Ann' },
      { userId: 'usr_bob', email: 'bob@a.test', name: null },
    ]);
    people.setPeople(ORG_B as OrgId, 'call_readers', [{ userId: 'usr_oz', email: 'oz@b.test', name: 'Oz' }]);
    expect((await api.call('GET', '/v1/inbox/teammates', 'reader')).body).toEqual({
      items: [
        { id: 'usr_ann', name: 'Ann', email: 'ann@a.test' },
        { id: 'usr_bob', name: null, email: 'bob@a.test' },
      ],
    });
    expect((await api.call('GET', '/v1/inbox/teammates', 'other')).body.items).toHaveLength(1);
    expect((await api.call('GET', '/v1/inbox/teammates', 'nobody')).status).toBe(403);
  });

  it("answers 503 while the kit can't, rather than an empty team", async () => {
    clock.advance(3_600_000);
    people.setKitDown(true);
    const refused = await api.call('GET', '/v1/inbox/teammates', 'reader');
    people.setKitDown(false);
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('unavailable');
  });
});

describe('notes and read state', () => {
  it('adds a note as an item with its event, which neither previews nor needs answering', async () => {
    // A minute before the note: two items at one instant would order by their random IDs.
    const cid = await smsConversation(0, minutes(-1), 'Original');
    const note = await api.call('POST', `/v1/inbox/conversations/${cid}/notes`, 'manager', {
      body: 'Called her back, no answer',
    });
    expect(note.status).toBe(201);
    expect(note.body).toMatchObject({ kind: 'note', channel: 'note', author_kind: 'staff', author_id: 'usr_ann' });
    const [created] = await inboxOutbox(database, 'inbox.note.created.v1');
    expect(created?.payload).toMatchObject({ conversation_id: cid, author_id: 'usr_ann' });
    expect((await conversations(database))[0]).toMatchObject({
      preview: 'Original',
      item_count: 2,
      needs_action: true,
    });
    expect((await items(database)).map((i) => i.kind)).toEqual(['incoming', 'note']);
  });

  it('gives a note back whole, however long, and no other item a note text', async () => {
    const cid = await smsConversation(0, minutes(-1), 'x'.repeat(400));
    const body = `Long story:\n${'é'.repeat(5_000)} end`;
    const note = await api.call('POST', `/v1/inbox/conversations/${cid}/notes`, 'manager', { body });
    expect(note.body.note_text).toBe(body);
    expect(Array.from(note.body.preview as string)).toHaveLength(280);
    const read = await api.call('GET', `/v1/inbox/conversations/${cid}`, 'reader');
    expect(read.body.items.map((one: { note_text: string | null }) => one.note_text)).toEqual([null, body]);
  });

  it('keeps read and starred per person', async () => {
    const cid = await smsConversation();
    const read = await api.call('POST', `/v1/inbox/conversations/${cid}/read`, 'manager', { starred: true });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ unread: false, starred: true });
    expect((await api.call('GET', `/v1/inbox/conversations/${cid}`, 'colleague')).body).toMatchObject({
      unread: true,
      starred: false,
    });
    const unread = await api.call('POST', `/v1/inbox/conversations/${cid}/read`, 'manager', { unread: true });
    expect(unread.body).toMatchObject({ unread: true, starred: true });
  });
});

describe('labels', () => {
  it('creates, renames, nests, attaches, detaches and deletes', async () => {
    const cid = await smsConversation();
    const parent = await api.call('POST', '/v1/inbox/labels', 'manager', { name: 'Clients', color: '#336699' });
    expect(parent.status).toBe(201);
    expect((await api.call('POST', '/v1/inbox/labels', 'manager', { name: 'Clients' })).status).toBe(409);
    const child = await api.call('POST', '/v1/inbox/labels', 'manager', {
      name: 'VIP',
      parent_id: parent.body.id,
      position: 1,
    });
    expect(child.body.parent_id).toBe(parent.body.id);
    expect(
      (await api.call('PATCH', `/v1/inbox/labels/${parent.body.id}`, 'manager', { parent_id: child.body.id })).status,
    ).toBe(422);
    const renamed = await api.call('PATCH', `/v1/inbox/labels/${child.body.id}`, 'manager', { name: 'Gold' });
    expect(renamed.body.name).toBe('Gold');
    const list = await api.call('GET', '/v1/inbox/labels', 'reader');
    expect(list.body.items.map((l: { name: string }) => l.name)).toEqual(['Clients', 'Gold']);

    const attached = await api.call('PUT', `/v1/inbox/conversations/${cid}/labels/${child.body.id}`, 'manager');
    expect(attached.status).toBe(200);
    expect(attached.body.label_ids).toEqual([child.body.id]);
    expect((await api.call('PUT', `/v1/inbox/conversations/${cid}/labels/lbl_nope`, 'manager')).status).toBe(404);
    expect((await api.call('DELETE', `/v1/inbox/conversations/${cid}/labels/${child.body.id}`, 'manager')).status).toBe(
      204,
    );
    expect((await api.call('GET', `/v1/inbox/conversations/${cid}`, 'manager')).body.label_ids).toEqual([]);
    await api.call('PUT', `/v1/inbox/conversations/${cid}/labels/${child.body.id}`, 'manager');
    expect((await api.call('DELETE', `/v1/inbox/labels/${child.body.id}`, 'manager')).status).toBe(204);
    expect((await api.call('GET', `/v1/inbox/conversations/${cid}`, 'manager')).body.label_ids).toEqual([]);
    expect((await api.call('DELETE', `/v1/inbox/labels/${child.body.id}`, 'manager')).status).toBe(404);
  });
});

describe('saved views', () => {
  it('keeps private views to their author, shares team views, and lists by a view', async () => {
    const t0 = clock.now();
    await smsConversation(0, t0);
    await deliver(
      database,
      'email',
      ORG_A,
      emailMessage({ id: id('e'), thread: id('et'), from: mail(), at: minutes(1, t0) }),
    );
    const mine = await api.call('POST', '/v1/inbox/views', 'manager', { name: 'Email', filter: { channel: 'email' } });
    expect(mine.status).toBe(201);
    expect(mine.body).toMatchObject({ shared: false, sort: 'newest', filter: { channel: 'email' } });
    const team = await api.call('POST', '/v1/inbox/views', 'manager', {
      name: 'Texts',
      shared: true,
      filter: { channel: 'sms' },
    });

    expect(
      (await api.call('GET', '/v1/inbox/views', 'colleague')).body.items.map((v: { name: string }) => v.name),
    ).toEqual(['Texts']);
    expect((await api.call('GET', '/v1/inbox/views', 'manager')).body.items).toHaveLength(2);
    expect((await api.call('GET', `/v1/inbox/conversations?view_id=${mine.body.id}`, 'colleague')).status).toBe(404);

    const byView = await api.call('GET', `/v1/inbox/conversations?view_id=${mine.body.id}`, 'manager');
    expect(byView.body.items.map((c: { identity: string }) => c.identity)).toEqual([`email:${mail()}`]);
    const overridden = await api.call(
      'GET',
      `/v1/inbox/conversations?view_id=${team.body.id}&channel=email`,
      'colleague',
    );
    expect(overridden.body.items).toHaveLength(1);

    const changed = await api.call('PATCH', `/v1/inbox/views/${mine.body.id}`, 'manager', {
      name: 'All mail',
      sort: 'oldest',
    });
    expect(changed.body).toMatchObject({ name: 'All mail', sort: 'oldest' });
    expect((await api.call('PATCH', `/v1/inbox/views/${mine.body.id}`, 'colleague', { name: 'Mine now' })).status).toBe(
      404,
    );
    expect((await api.call('DELETE', `/v1/inbox/views/${mine.body.id}`, 'colleague')).status).toBe(404);
    expect((await api.call('DELETE', `/v1/inbox/views/${mine.body.id}`, 'manager')).status).toBe(204);
  });
});

describe('POST /v1/inbox/conversations/{id}/replies', () => {
  it('asks the sms module to text the number, with the brief’s event', async () => {
    const cid = await smsConversation();
    const res = await api.call('POST', `/v1/inbox/conversations/${cid}/replies`, 'manager', {
      body_text: 'We open at 9.',
    });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      conversation_id: cid,
      channel: 'sms',
      source_thread_id: id('t'),
      status: 'requested',
    });
    const [requested] = await inboxOutbox(database, 'inbox.reply.requested.v1');
    expect(requested?.payload).toEqual({
      reply_id: res.body.reply_id,
      conversation_id: cid,
      channel: 'sms',
      source_module: 'sms',
      source_thread_id: id('t'),
      contact_id: null,
      to: phone(),
      subject: null,
      body_text: 'We open at 9.',
      author_id: 'usr_ann',
      author_name: null,
      requested_at: clock.now().toISOString(),
    });
    // Nothing else is written: the reply comes back as the sms module's message.
    expect((await items(database)).map((i) => i.kind)).toEqual(['incoming']);
  });

  it('answers an email with Re: its subject, and a chat without an address', async () => {
    const t0 = clock.now();
    await deliver(
      database,
      'email',
      ORG_A,
      emailMessage({ id: id('e'), thread: id('et'), from: mail(), subject: 'Order 42', at: t0 }),
    );
    const email = (await conversations(database))[0]?.id as string;
    const res = await api.call('POST', `/v1/inbox/conversations/${email}/replies`, 'manager', {
      body_text: 'Shipped today.',
    });
    expect(res.status).toBe(202);
    const [mailReply] = await inboxOutbox(database, 'inbox.reply.requested.v1');
    expect(mailReply?.payload).toMatchObject({ channel: 'email', to: mail(), subject: 'Re: Order 42' });

    await deliver(database, 'chat', ORG_A, chatMessage({ id: id('cm'), conversation: id('chc'), at: minutes(1, t0) }));
    const chat = (await conversations(database)).find((c) => c.identity_key === `chat:${id('chc')}`)?.id as string;
    expect(
      (await api.call('POST', `/v1/inbox/conversations/${chat}/replies`, 'manager', { body_text: 'Hi', to: phone() }))
        .status,
    ).toBe(422);
    const ok = await api.call('POST', `/v1/inbox/conversations/${chat}/replies`, 'manager', { body_text: 'Hi' });
    expect(ok.body).toMatchObject({ channel: 'chat', source_thread_id: id('chc') });
  });

  it('asks for no text or email on a tier without them, and still answers a chat', async () => {
    const services = servicesFor(database);
    services.domains.limits = new FakeBillingLimits({ now: clock.now });
    const free = testApi(services, { manager: caller(['voice.calls.manage'], ORG_A, 'usr_ann') });
    const reply = (cid: string) =>
      free.call('POST', `/v1/inbox/conversations/${cid}/replies`, 'manager', { body_text: 'Hi' });
    const texts = await reply(await smsConversation());
    expect(texts.status).toBe(403);
    expect(texts.body).toMatchObject({ code: 'plan_required', feature: 'texts', plan: { key: 'starter' } });
    const email = { id: id('e'), thread: id('et'), from: mail(), subject: 'Order 42', at: clock.now() };
    await deliver(database, 'email', ORG_A, emailMessage(email));
    const mailed = (await conversations(database)).find((c) => c.identity_key !== `phone:${phone()}`)?.id as string;
    expect((await reply(mailed)).body).toMatchObject({ code: 'plan_required', feature: 'email' });
    // A refusal leaves no request behind.
    expect(await inboxOutbox(database, 'inbox.reply.requested.v1')).toEqual([]);
    await deliver(database, 'chat', ORG_A, chatMessage({ id: id('cm'), conversation: id('chc'), at: clock.now() }));
    const chat = (await conversations(database)).find((c) => c.identity_key === `chat:${id('chc')}`)?.id as string;
    expect((await reply(chat)).status).toBe(202);
  });

  it('refuses a conversation with nothing to answer in', async () => {
    const callId = await addCall(database, ORG_A, { agentId: 'agt_1', from: phone() });
    await deliver(database, 'calls', ORG_A, {
      type: 'calls.call.ended.v1',
      aggregateId: callId,
      payload: { call_id: callId },
    });
    const cid = (await conversations(database))[0]?.id as string;
    expect(
      (await api.call('POST', `/v1/inbox/conversations/${cid}/replies`, 'manager', { body_text: 'Hi' })).status,
    ).toBe(409);
    expect(
      (await api.call('POST', `/v1/inbox/conversations/${cid}/replies`, 'manager', { body_text: '' })).status,
    ).toBe(422);
  });
});

describe('another organization', () => {
  it('sees none of these conversations, labels or views', async () => {
    const cid = await smsConversation();
    const label = (await api.call('POST', '/v1/inbox/labels', 'manager', { name: 'Mine' })).body;
    const view = (await api.call('POST', '/v1/inbox/views', 'manager', { name: 'Team', shared: true })).body;
    expect((await api.call('GET', '/v1/inbox/conversations', 'other')).body.items).toEqual([]);
    expect((await api.call('GET', `/v1/inbox/conversations/${cid}`, 'other')).status).toBe(404);
    expect((await api.call('PATCH', `/v1/inbox/conversations/${cid}`, 'other', { status: 'done' })).status).toBe(404);
    expect((await api.call('POST', `/v1/inbox/conversations/${cid}/notes`, 'other', { body: 'x' })).status).toBe(404);
    expect((await api.call('POST', `/v1/inbox/conversations/${cid}/replies`, 'other', { body_text: 'x' })).status).toBe(
      404,
    );
    expect((await api.call('GET', '/v1/inbox/labels', 'other')).body.items).toEqual([]);
    expect((await api.call('PATCH', `/v1/inbox/labels/${label.id}`, 'other', { name: 'Theirs' })).status).toBe(404);
    expect((await api.call('GET', '/v1/inbox/views', 'other')).body.items).toEqual([]);
    expect((await api.call('DELETE', `/v1/inbox/views/${view.id}`, 'other')).status).toBe(404);
  });
});
