// The organization's endpoints (src/routes.ts): mailboxes (add, read, change with If-Match, delete or
// disable), threads and their mails with cursors, a mail's text, the scopes each needs, and one
// organization never seeing another's.

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  addContact,
  asCore,
  asEmail,
  type Harness,
  harness,
  mailbox,
  ORG_A,
  ORG_B,
  reset,
  send,
  tokenOf,
} from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await reset(database);
  h = harness(database);
});

describe('/v1/email/mailboxes', () => {
  it('adds a mailbox, verified when Voice sends from its domain, and lists, reads and changes it', async () => {
    const made = await h.as(ORG_A, 'POST', '/v1/email/mailboxes', {
      address: 'Hello@Mail.Maple.test',
      display_name: 'Maple',
    });
    expect(made.status).toBe(201);
    expect(made.body.address).toBe('hello@mail.maple.test');
    expect(made.body.verified_at).toBe(h.clock.now().toISOString());
    expect(made.body.receives).toBe(true);
    expect(made.body.sends).toBe(true);
    expect(made.body.enabled).toBe(true);
    const unverified = await mailbox(h, ORG_A, 'front@maple.example');
    expect(unverified.verified_at).toBeNull();

    const list = await h.as(ORG_A, 'GET', '/v1/email/mailboxes?limit=1');
    expect(list.body.items).toHaveLength(1);
    expect(typeof list.body.next_cursor).toBe('string');
    const rest = await h.as(ORG_A, 'GET', `/v1/email/mailboxes?limit=1&cursor=${list.body.next_cursor}`);
    expect(rest.body.items).toHaveLength(1);
    expect(rest.body.next_cursor).toBeNull();

    const read = await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${made.body.id}`);
    expect(read.etag).not.toBeNull();
    const stale = await h.as(
      ORG_A,
      'PATCH',
      `/v1/email/mailboxes/${made.body.id}`,
      { display_name: 'X' },
      { 'if-match': '"stale"' },
    );
    expect(stale.status).toBe(412);
    const changed = await h.as(
      ORG_A,
      'PATCH',
      `/v1/email/mailboxes/${made.body.id}`,
      { display_name: 'Maple Dental', enabled: false },
      { 'if-match': read.etag ?? '' },
    );
    expect(changed.status).toBe(200);
    expect(changed.body.display_name).toBe('Maple Dental');
    expect(changed.body.enabled).toBe(false);
  });

  it("refuses an address that isn't one, and one that is already a mailbox, here or elsewhere", async () => {
    expect((await h.as(ORG_A, 'POST', '/v1/email/mailboxes', { address: 'nope' })).status).toBe(422);
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    expect((await h.as(ORG_A, 'POST', '/v1/email/mailboxes', { address: 'hello@mail.maple.test' })).status).toBe(409);
    expect((await h.as(ORG_B, 'POST', '/v1/email/mailboxes', { address: 'hello@mail.maple.test' })).status).toBe(409);
  });

  it('deletes a mailbox with no mail, and disables one with mail, which adding it again enables', async () => {
    const empty = await mailbox(h, ORG_A, 'a@mail.maple.test');
    const etag = (await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${empty.id}`)).etag ?? '';
    expect(
      (await h.as(ORG_A, 'DELETE', `/v1/email/mailboxes/${empty.id}`, undefined, { 'if-match': etag })).status,
    ).toBe(204);
    expect((await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${empty.id}`)).status).toBe(404);

    const used = await mailbox(h, ORG_A, 'b@mail.maple.test');
    await h.inbound(tokenOf(used), { from: 'ana@example.com', subject: 'Hi', text: 'Hello' });
    const etag2 = (await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${used.id}`)).etag ?? '';
    expect(
      (await h.as(ORG_A, 'DELETE', `/v1/email/mailboxes/${used.id}`, undefined, { 'if-match': etag2 })).status,
    ).toBe(204);
    expect((await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${used.id}`)).body.enabled).toBe(false);
    const again = await h.as(ORG_A, 'POST', '/v1/email/mailboxes', { address: 'b@mail.maple.test' });
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(used.id);
    expect(again.body.enabled).toBe(true);
  });

  it("shows one organization none of another's mailboxes", async () => {
    const other = await mailbox(h, ORG_B, 'desk@mail.maple.test');
    expect((await h.as(ORG_A, 'GET', '/v1/email/mailboxes')).body.items).toEqual([]);
    expect((await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${other.id}`)).status).toBe(404);
  });

  it('needs the agents scope to change mailboxes, and the calls read scope to read mail', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Hello' });
    const reader = `${ORG_A}:read`;
    expect((await h.as(reader, 'POST', '/v1/email/mailboxes', { address: 'x@mail.maple.test' })).status).toBe(403);
    expect((await h.as(reader, 'GET', `/v1/email/mailboxes/${box.id}`)).status).toBe(403);
    expect((await h.as(reader, 'GET', '/v1/email/threads')).status).toBe(200);
    expect((await h.request('GET', '/v1/email/threads')).status).toBe(401);
  });
});

describe('/v1/email/threads', () => {
  it('lists threads, the latest first, a page at a time, by mailbox or contact', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const ids: string[] = [];
    for (const i of [1, 2, 3]) {
      h.clock.advance(60_000);
      ids.push((await send(h, ORG_A, { to: `p${i}@example.com`, subject: `S${i}`, bodyText: 'x' })).threadId);
    }
    const first = await h.as(ORG_A, 'GET', '/v1/email/threads?limit=2');
    expect(first.body.items.map((one: { id: string }) => one.id)).toEqual([ids[2], ids[1]]);
    const second = await h.as(ORG_A, 'GET', `/v1/email/threads?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.items.map((one: { id: string }) => one.id)).toEqual([ids[0]]);
    expect(second.body.next_cursor).toBeNull();
    const item = first.body.items[0];
    expect(item).toMatchObject({ counterpart: 'p3@example.com', subject: 'S3', message_count: 1, mailbox_id: box.id });
    expect((await h.as(ORG_A, 'GET', `/v1/email/threads?mailbox_id=${box.id}`)).body.items).toHaveLength(3);
    expect((await h.as(ORG_A, 'GET', '/v1/email/threads?contact_id=con_none')).body.items).toEqual([]);
    expect((await h.as(ORG_A, 'GET', '/v1/email/threads?cursor=bad')).status).toBe(422);
  });

  it("lists a thread's mails, the oldest first, and reads a mail's text", async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const incoming = await h.inbound(tokenOf(box), { from: 'ana@example.com', subject: 'Q', text: 'Open?' });
    h.clock.advance(1_000);
    const answer = await send(h, ORG_A, { to: '', subject: '', bodyText: 'Yes.', threadId: incoming.body.thread_id });
    const listed = await h.as(ORG_A, 'GET', `/v1/email/threads/${incoming.body.thread_id}/messages`);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((one: { id: string; direction: string }) => [one.id, one.direction])).toEqual([
      [incoming.body.message_id, 'inbound'],
      [answer.messageId, 'outbound'],
    ]);
    expect(listed.body.items[1]).toMatchObject({ status: 'queued', to: ['ana@example.com'], subject: 'Re: Q' });
    const body = await h.as(ORG_A, 'GET', `/v1/email/messages/${answer.messageId}/body`);
    expect(body.body).toEqual({ id: answer.messageId, text: 'Yes.' });
    expect((await h.as(ORG_A, 'GET', '/v1/email/threads/emt_none/messages')).status).toBe(404);
    expect((await h.as(ORG_A, 'GET', '/v1/email/messages/eml_none/body')).status).toBe(404);
  });

  it('names who a thread is with: the contact, else the name on their latest mail', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const names = async () =>
      (await h.as(ORG_A, 'GET', '/v1/email/threads')).body.items.map((one: { person_name: string }) => one.person_name);
    await send(h, ORG_A, { to: 'zoe@example.com', subject: 'Hi', bodyText: 'x' });
    expect(await names()).toEqual([null]);
    h.clock.advance(60_000);
    await h.inbound(tokenOf(box), { from: 'Ana R <ana@example.com>', subject: 'Q', text: 'Open?' });
    expect(await names()).toEqual(['Ana R', null]);
    await addContact(database, ORG_A, 'con_zoe', ['zoe@example.com']);
    await asCore(database, (trx) =>
      trx.updateTable('core.contacts').set({ display_name: 'Zoe Lind' }).where('id', '=', 'con_zoe').execute(),
    );
    await asEmail(database, (trx) =>
      trx
        .updateTable('email.threads')
        .set({ contact_id: 'con_zoe' })
        .where('counterpart', '=', 'zoe@example.com')
        .execute(),
    );
    expect(await names()).toEqual(['Ana R', 'Zoe Lind']);
  });

  it('reads one mail, and gives a link to an attached file under its own name', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const mail = await h.inbound(tokenOf(box), {
      from: 'ana@example.com',
      subject: 'Plan',
      text: 'Attached',
      attachments: [
        { name: 'plan été.pdf', type: 'application/pdf', content: Buffer.from('%PDF-1').toString('base64') },
      ],
    });
    const path = `/v1/email/messages/${mail.body.message_id}`;
    const read = await h.as(`${ORG_A}:read`, 'GET', path);
    expect(read.body).toMatchObject({ id: mail.body.message_id, attachments: [{ file_name: 'plan été.pdf' }] });
    const file = `${path}/attachments/${read.body.attachments[0].id}/file`;

    const link = await h.as(`${ORG_A}:read`, 'GET', file, undefined, { accept: 'application/json' });
    expect(link.status).toBe(200);
    expect(link.body.expires_at).toBe(new Date(h.clock.now().getTime() + 300_000).toISOString());
    const served = await h.r2.downloadThroughSignedUrl(link.body.url);
    if (served.status !== 200) throw new Error('the link does not work');
    expect(new TextDecoder().decode(served.body)).toBe('%PDF-1');
    expect(served.contentType).toBe('application/pdf');
    expect(served.disposition).toBe(`attachment;filename="plan__t_.pdf";filename*=UTF-8''plan%20%C3%A9t%C3%A9.pdf`);
    const redirect = await h.request('GET', file, { token: ORG_A });
    expect(redirect.status).toBe(302);

    // Another organization, another mail's file, no permission, and a file retention deleted.
    expect((await h.as(ORG_B, 'GET', path)).status).toBe(404);
    expect((await h.as(ORG_B, 'GET', file)).status).toBe(404);
    const second = await h.inbound(tokenOf(box), { from: 'ana@example.com', subject: 'Other', text: 'x' });
    expect((await h.as(ORG_A, 'GET', file.replace(mail.body.message_id, second.body.message_id))).status).toBe(404);
    expect((await h.request('GET', file)).status).toBe(401);
    for (const key of h.r2.keys()) await h.r2.delete(key);
    expect((await h.as(ORG_A, 'GET', file)).status).toBe(404);
  });

  it('reads a text from the store that held it before a switch', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Hi', bodyText: 'Kept in R2' });
    const key = (
      await asEmail(database, (trx) =>
        trx
          .selectFrom('email.messages')
          .select('text_key')
          .where('id', '=', queued.messageId)
          .executeTakeFirstOrThrow(),
      )
    ).text_key as string;
    // Moved to S3 only, as if R2 lost it after a switch.
    h.s3.seed(key, 'Kept in S3', 'text/plain');
    await h.r2.delete(key);
    expect((await h.as(ORG_A, 'GET', `/v1/email/messages/${queued.messageId}/body`)).body.text).toBe('Kept in S3');
  });
});
