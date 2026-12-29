// Mail coming in (src/inbound.ts, POST /hooks/email/{routeToken}): the secret, the mailbox, threading
// by In-Reply-To, References, the vendor's ID and the subject, the contact, objects in storage,
// repeats, attachments, spam; and bounces and complaints, which suppress addresses.

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EMAIL_EVENTS } from '../src/events.ts';
import { inboundSecretMatches, splitAddressList } from '../src/inbound.ts';
import {
  addContact,
  asEmail,
  type Harness,
  harness,
  type Json,
  mailbox,
  ORG_A,
  ORG_B,
  outbox,
  reset,
  SECRET,
  send,
  tokenOf,
} from './helpers.ts';

const database = useTestDatabase();
let h: Harness;
let box: Json;
let token: string;

beforeEach(async () => {
  await reset(database);
  h = harness(database);
  box = await mailbox(h, ORG_A, 'hello@mail.maple.test', { display_name: 'Maple Dental' });
  token = tokenOf(box);
});

const message = (id: string) =>
  asEmail(database, (trx) =>
    trx.selectFrom('email.messages').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
  );
const threads = () =>
  asEmail(database, (trx) => trx.selectFrom('email.threads').selectAll().orderBy('created_at').execute());
const text = (store: Harness['r2'], key: string | null) =>
  new TextDecoder().decode(store.bytesOf(key ?? '') ?? new Uint8Array());

describe('the inbound webhook', () => {
  it('shows each mailbox the URL its mail is posted to', () => {
    expect(box.inbound_url).toMatch(/^https:\/\/voice\.example\.test\/hooks\/email\/[A-Za-z0-9_-]{32}$/);
  });

  it('refuses a post without the secret, with another secret, or while no secret is set', async () => {
    const mail = { from: 'ana@example.com', to: 'hello@mail.maple.test', subject: 'Hi', text: 'Hello' };
    expect((await h.inbound(token, mail, null)).status).toBe(401);
    expect((await h.inbound(token, mail, 'Bearer wrong-secret')).status).toBe(401);
    expect((await h.inbound(token, mail, SECRET)).status).toBe(401);
    expect(inboundSecretMatches(undefined, `Bearer ${SECRET}`)).toBe(false);
    expect(inboundSecretMatches(SECRET, `bearer ${SECRET}`)).toBe(true);
    const unset = harness(database, { inboundSecret: undefined });
    expect((await unset.inbound(token, mail)).status).toBe(401);
    expect(await threads()).toEqual([]);
  });

  it("answers 404 for a route token no mailbox has, and 422 for a body that isn't a mail", async () => {
    expect((await h.inbound('A'.repeat(32), { from: 'ana@example.com', text: 'x' })).status).toBe(404);
    expect((await h.inbound(token, 'not json')).status).toBe(422);
    const bad = await h.inbound(token, { subject: 'no sender' });
    expect(bad.status).toBe(422);
    expect((await h.inbound(token, { from: 'not an address', text: 'x' })).status).toBe(422);
  });

  it('stores a mail: headers in the database, text, HTML and the post in storage, a new thread with the contact', async () => {
    await addContact(database, ORG_A, 'con_ana', ['ana@example.com']);
    const res = await h.inbound(token, {
      from: '"Silva, Ana" <Ana@Example.com>',
      to: 'Maple Dental <hello@mail.maple.test>',
      cc: ['bo@example.com'],
      subject: 'Moving my visit',
      message_id: '<abc@mail.example.com>',
      text: 'Can we move it to Friday?',
      html: '<p>Can we move it to <b>Friday</b>?</p>',
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('stored');
    const row = await message(res.body.message_id);
    expect(row.direction).toBe('inbound');
    expect(row.status).toBe('received');
    expect(row.from_address).toBe('ana@example.com');
    expect(row.from_name).toBe('Silva, Ana');
    expect(row.to_addresses).toEqual(['hello@mail.maple.test']);
    expect(row.cc_addresses).toEqual(['bo@example.com']);
    expect(row.message_id_header).toBe('<abc@mail.example.com>');
    expect(row.snippet).toBe('Can we move it to Friday?');
    expect(text(h.r2, row.text_key)).toBe('Can we move it to Friday?');
    expect(text(h.r2, row.html_key)).toBe('<p>Can we move it to <b>Friday</b>?</p>');
    expect(JSON.parse(text(h.r2, row.raw_key)).subject).toBe('Moving my visit');
    const [thread] = await threads();
    expect(thread?.counterpart).toBe('ana@example.com');
    expect(thread?.contact_id).toBe('con_ana');
    expect(thread?.subject).toBe('Moving my visit');
    const events = await outbox(database);
    expect(events.map((one) => one.type)).toEqual([EMAIL_EVENTS.messageReceived, EMAIL_EVENTS.threadUpdated]);
    expect(events[0]?.payload).toMatchObject({
      direction: 'incoming',
      from: 'ana@example.com',
      contact_id: 'con_ana',
      preview: 'Can we move it to Friday?',
      thread_id: thread?.id,
    });
    // The body through the API.
    const body = await h.as(ORG_A, 'GET', `/v1/email/messages/${row.id}/body`);
    expect(body.body).toEqual({ id: row.id, text: 'Can we move it to Friday?' });
  });

  it('answers a repeated post of the same mail as stored, keeping one copy', async () => {
    const mail = { from: 'ana@example.com', subject: 'Hi', message_id: '<rep@example.com>', text: 'Hello' };
    const first = await h.inbound(token, mail);
    const again = await h.inbound(token, mail);
    expect(again.body).toEqual({
      status: 'duplicate',
      message_id: first.body.message_id,
      thread_id: first.body.thread_id,
    });
    expect(h.r2.keys().filter((key) => key.includes('/email/'))).toHaveLength(2);
    // A mail with no Message-ID is known by its content.
    const plain = { from: 'bo@example.com', subject: 'Hi', text: 'No ID' };
    expect((await h.inbound(token, plain)).body.status).toBe('stored');
    expect((await h.inbound(token, plain)).body.status).toBe('duplicate');
  });

  it('keeps attachments in storage, and reads text from HTML when there is no text', async () => {
    const res = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'X-ray',
      html: '<p>Here it is.</p><br>Thanks',
      attachments: [
        { name: 'xray.png', type: 'image/png', content: Buffer.from('png bytes').toString('base64') },
        {
          name: 'logo.gif',
          type: 'image/gif',
          content: Buffer.from('gif').toString('base64'),
          content_id: 'logo@x',
          inline: true,
        },
      ],
    });
    const row = await message(res.body.message_id);
    expect(row.has_attachments).toBe(true);
    expect(text(h.r2, row.text_key)).toContain('Here it is.');
    const files = await asEmail(database, (trx) =>
      trx.selectFrom('email.attachments').selectAll().where('message_id', '=', row.id).orderBy('file_name').execute(),
    );
    expect(
      files.map((one) => [one.file_name, one.content_type, Number(one.size_bytes), one.inline, one.content_id]),
    ).toEqual([
      ['logo.gif', 'image/gif', 3, true, '<logo@x>'],
      ['xray.png', 'image/png', 9, false, null],
    ]);
    expect(text(h.r2, files[1]?.storage_key ?? null)).toBe('png bytes');
    const listed = await h.as(ORG_A, 'GET', `/v1/email/threads/${res.body.thread_id}/messages`);
    expect(listed.body.items[0].attachments).toHaveLength(2);
  });

  it('keeps a mail the receiving service called spam, as spam', async () => {
    const res = await h.inbound(token, { from: 'win@prize.example', subject: 'You won', text: 'Click', spam: true });
    expect((await message(res.body.message_id)).status).toBe('spam');
  });

  it("ignores a mail to a mailbox that no longer receives, and doesn't store it", async () => {
    const current = await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${box.id}`);
    await h.as(
      ORG_A,
      'PATCH',
      `/v1/email/mailboxes/${box.id}`,
      { receives: false },
      { 'if-match': current.etag ?? '' },
    );
    const res = await h.inbound(token, { from: 'ana@example.com', subject: 'Hi', text: 'Hello' });
    expect(res.body).toEqual({ status: 'ignored' });
    expect(await threads()).toEqual([]);
  });
});

describe('threading', () => {
  it('joins the thread of the mail it answers, by In-Reply-To', async () => {
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Your visit', bodyText: 'See you at 3.' });
    await h.runSends();
    const reply = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'Re: Your visit',
      message_id: '<r1@example.com>',
      in_reply_to: queued.messageIdHeader,
      text: 'Thanks!',
    });
    expect(reply.body.thread_id).toBe(queued.threadId);
    const [thread] = await threads();
    expect(thread?.message_count).toBe(2);
  });

  it("joins by References, and by the vendor's ID when the vendor wrote its own Message-ID", async () => {
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Visit', bodyText: 'Hi' });
    await h.runSends();
    const sent = await message(queued.messageId);
    const byReferences = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'Something else',
      message_id: '<r2@example.com>',
      references: `<unknown@x> ${queued.messageIdHeader}`,
      text: 'A',
    });
    expect(byReferences.body.thread_id).toBe(queued.threadId);
    const byVendor = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'Other',
      message_id: '<r3@example.com>',
      in_reply_to: `<${sent.provider_message_id}@email.amazonses.com>`,
      text: 'B',
    });
    expect(byVendor.body.thread_id).toBe(queued.threadId);
  });

  it('joins the latest thread with the same sender and subject, else starts one', async () => {
    const first = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'Invoice',
      text: '1',
      message_id: '<i1@x>',
    });
    const second = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'RE: invoice',
      text: '2',
      message_id: '<i2@x>',
    });
    expect(second.body.thread_id).toBe(first.body.thread_id);
    const other = await h.inbound(token, {
      from: 'bo@example.com',
      subject: 'Invoice',
      text: '3',
      message_id: '<i3@x>',
    });
    expect(other.body.thread_id).not.toBe(first.body.thread_id);
    h.clock.advance(61 * 86_400_000);
    const later = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'Invoice',
      text: '4',
      message_id: '<i4@x>',
    });
    expect(later.body.thread_id).not.toBe(first.body.thread_id);
  });

  it('answers in a thread with the headers that thread it, to its counterpart, from its mailbox', async () => {
    const incoming = await h.inbound(token, {
      from: 'ana@example.com',
      subject: 'Question',
      message_id: '<q1@example.com>',
      references: '<root@example.com>',
      text: 'Are you open Monday?',
    });
    const answer = await send(h, ORG_A, {
      to: '',
      subject: '',
      bodyText: 'Yes, 9 to 5.',
      threadId: incoming.body.thread_id,
    });
    expect(answer.threadId).toBe(incoming.body.thread_id);
    await h.runSends();
    const mail = h.mailer.sent[0];
    expect(mail?.to).toEqual(['ana@example.com']);
    expect(mail?.subject).toBe('Re: Question');
    expect(mail?.inReplyTo).toBe('<q1@example.com>');
    expect(mail?.references).toEqual(['<root@example.com>', '<q1@example.com>']);
  });

  it("keeps each organization's mail apart", async () => {
    const other = await mailbox(h, ORG_B, 'desk@mail.maple.test');
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Visit', bodyText: 'Hi' });
    // A mail to B's mailbox naming A's Message-ID starts a thread in B.
    const res = await h.inbound(tokenOf(other), {
      from: 'ana@example.com',
      subject: 'Visit',
      in_reply_to: queued.messageIdHeader,
      text: 'Hello',
    });
    expect(res.body.thread_id).not.toBe(queued.threadId);
    const listedA = await h.as(ORG_A, 'GET', '/v1/email/threads');
    const listedB = await h.as(ORG_B, 'GET', '/v1/email/threads');
    expect(listedA.body.items.map((one: { id: string }) => one.id)).toEqual([queued.threadId]);
    expect(listedB.body.items.map((one: { id: string }) => one.id)).toEqual([res.body.thread_id]);
    expect((await h.as(ORG_B, 'GET', `/v1/email/threads/${queued.threadId}/messages`)).status).toBe(404);
    expect((await h.as(ORG_B, 'GET', `/v1/email/messages/${queued.messageId}/body`)).status).toBe(404);
  });
});

describe('bounces and complaints', () => {
  it('marks a hard bounce bounced and suppresses the address, so the next mail is not sent', async () => {
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Visit', bodyText: 'Hi' });
    await h.runSends();
    const res = await h.inbound(token, {
      type: 'bounce',
      recipients: ['Ana@Example.com'],
      message_id: queued.messageIdHeader,
    });
    expect(res.body).toEqual({ status: 'recorded', message_id: queued.messageId, suppressed: 1 });
    const row = await message(queued.messageId);
    expect(row.status).toBe('bounced');
    expect(row.error).toBe('bounce');
    const updated = await outbox(database, EMAIL_EVENTS.messageUpdated);
    expect(updated.map((one) => one.payload.status)).toEqual(['sent', 'bounced']);
    await send(h, ORG_A, { to: 'ana@example.com', subject: 'Again', bodyText: 'Hi' });
    expect(await h.runSends()).toEqual(['suppressed']);
  });

  it("finds the mail by the vendor's ID, keeps a complaint's status, and suppresses nothing for a temporary bounce", async () => {
    const queued = await send(h, ORG_A, { to: 'ana@example.com', subject: 'Visit', bodyText: 'Hi' });
    await h.runSends();
    const sent = await message(queued.messageId);
    const soft = await h.inbound(token, {
      type: 'bounce',
      recipients: ['ana@example.com'],
      provider_message_id: sent.provider_message_id,
      permanent: false,
    });
    expect(soft.body).toEqual({ status: 'recorded', message_id: queued.messageId, suppressed: 0 });
    expect((await message(queued.messageId)).status).toBe('sent');
    const complaint = await h.inbound(token, {
      type: 'complaint',
      recipients: ['ana@example.com'],
      message_id: queued.messageIdHeader,
    });
    expect(complaint.body.suppressed).toBe(1);
    const row = await message(queued.messageId);
    expect(row.status).toBe('sent');
    expect(row.error).toBe('complaint');
    const list = await asEmail(database, (trx) => trx.selectFrom('email.suppressions').selectAll().execute());
    expect(list.map((one) => [one.org_id, one.address, one.reason])).toEqual([[ORG_A, 'ana@example.com', 'complaint']]);
  });

  it('records a bounce even for a mailbox that no longer receives', async () => {
    const current = await h.as(ORG_A, 'GET', `/v1/email/mailboxes/${box.id}`);
    await h.as(
      ORG_A,
      'PATCH',
      `/v1/email/mailboxes/${box.id}`,
      { receives: false },
      { 'if-match': current.etag ?? '' },
    );
    const res = await h.inbound(token, { type: 'bounce', recipients: ['x@example.com'] });
    expect(res.body).toEqual({ status: 'recorded', message_id: null, suppressed: 1 });
  });
});

describe('splitAddressList', () => {
  it('splits on commas outside quotes and angle brackets', () => {
    expect(splitAddressList('a@x.com, "Silva, Ana" <ana@y.com>,<b,c@z.com>')).toEqual([
      'a@x.com',
      '"Silva, Ana" <ana@y.com>',
      '<b,c@z.com>',
    ]);
  });
});
