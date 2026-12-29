// The email module's consumers (src/consumers.ts), through the event relay: core's contact events keep
// the threads' contact right; the inbox's reply requests for the email channel go out as mails, once,
// on the thread they answer, or come back as email.reply.failed.v1.

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  CONTACT_EVENTS,
  consumers,
  emailContactsConsumer,
  emailInboxRepliesConsumer,
  INBOX_REPLY_REQUESTED,
} from '../src/consumers.ts';
import { EMAIL_EVENTS } from '../src/events.ts';
import {
  addContact,
  asCore,
  asEmail,
  type Harness,
  harness,
  mailbox,
  ORG_A,
  ORG_B,
  outbox,
  publishContact,
  requestReply,
  reset,
  send,
  tokenOf,
} from './helpers.ts';

const database = useTestDatabase();
let h: Harness;
let n = 0;

beforeEach(async () => {
  await reset(database);
  h = harness(database);
  n += 1;
});

const address = (i: number) => `ana${n}_${i}@example.com`;
const contactOf = async (threadId: string) =>
  (
    await asEmail(database, (trx) =>
      trx.selectFrom('email.threads').select('contact_id').where('id', '=', threadId).executeTakeFirstOrThrow(),
    )
  ).contact_id;

describe('the consumers', () => {
  it('are the email module’s, on the contact events and the inbox reply requests', () => {
    expect(consumers).toEqual([emailContactsConsumer, emailInboxRepliesConsumer]);
    expect(emailContactsConsumer).toMatchObject({ consumer: 'email_contacts', module: 'email' });
    expect([...emailContactsConsumer.patterns]).toEqual([...CONTACT_EVENTS]);
    expect(emailInboxRepliesConsumer).toMatchObject({ consumer: 'email_inbox_replies', module: 'email' });
    expect([...emailInboxRepliesConsumer.patterns]).toEqual([INBOX_REPLY_REQUESTED]);
  });
});

describe('email_contacts', () => {
  it('links a thread to a contact created later, moves it on a merge and clears it on a delete', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const res = await h.inbound(tokenOf(box), { from: address(1), subject: 'Hi', text: 'Hello' });
    const threadId = res.body.thread_id as string;
    expect(await contactOf(threadId)).toBeNull();

    await addContact(database, ORG_A, `con_a${n}`, [address(1)]);
    await publishContact(database, 'core.contact.created.v1', ORG_A, `con_a${n}`, [address(1)]);
    await h.relay(['core']);
    expect(await contactOf(threadId)).toBe(`con_a${n}`);

    // Merged into another contact: core moves the identity and marks the old one merged.
    await addContact(database, ORG_A, `con_b${n}`, []);
    await asCore(database, async (trx) => {
      await trx
        .updateTable('core.contact_identities')
        .set({ contact_id: `con_b${n}` })
        .where('contact_id', '=', `con_a${n}`)
        .execute();
      await trx
        .updateTable('core.contacts')
        .set({ merged_into_id: `con_b${n}` })
        .where('id', '=', `con_a${n}`)
        .execute();
    });
    await publishContact(database, 'core.contact.merged.v1', ORG_A, `con_a${n}`, [address(1)], `con_b${n}`);
    await h.relay(['core']);
    expect(await contactOf(threadId)).toBe(`con_b${n}`);

    await asCore(database, async (trx) => {
      await trx.deleteFrom('core.contact_identities').where('contact_id', '=', `con_b${n}`).execute();
      await trx
        .deleteFrom('core.contacts')
        .where('id', 'in', [`con_a${n}`, `con_b${n}`])
        .execute();
    });
    await publishContact(database, 'core.contact.deleted.v1', ORG_A, `con_b${n}`, [address(1)]);
    await h.relay(['core']);
    expect(await contactOf(threadId)).toBeNull();

    const updates = (await outbox(database, EMAIL_EVENTS.threadUpdated)).map((one) => one.payload.contact_id);
    expect(updates).toEqual([null, `con_a${n}`, `con_b${n}`, null]);
  });

  it("leaves another organization's threads alone", async () => {
    const boxB = await mailbox(h, ORG_B, 'desk@mail.maple.test');
    const res = await h.inbound(tokenOf(boxB), { from: address(2), subject: 'Hi', text: 'Hello' });
    await addContact(database, ORG_A, `con_c${n}`, [address(2)]);
    await publishContact(database, 'core.contact.created.v1', ORG_A, `con_c${n}`, [address(2)]);
    await h.relay(['core']);
    expect(await contactOf(res.body.thread_id)).toBeNull();
  });
});

describe('email_inbox_replies', () => {
  it('sends a reply from the inbox on the thread it answers, once', async () => {
    const box = await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const incoming = await h.inbound(tokenOf(box), {
      from: address(1),
      subject: 'Question',
      message_id: '<q@example.com>',
      text: 'Open Monday?',
    });
    const reply = {
      reply_id: `rep_${n}`,
      conversation_id: 'ibc_1',
      channel: 'email',
      source_module: 'email',
      source_thread_id: incoming.body.thread_id,
      contact_id: null,
      to: address(1),
      subject: null,
      body_text: 'Yes, from 9.',
      author_id: 'usr_staff',
      author_name: 'Sam',
      requested_at: h.clock.now().toISOString(),
    };
    await requestReply(database, ORG_A, reply);
    await h.relay(['inbox']);
    // The same request again (another event) writes nothing more.
    await requestReply(database, ORG_A, reply);
    await h.relay(['inbox']);
    const rows = await asEmail(database, (trx) =>
      trx.selectFrom('email.messages').selectAll().where('direction', '=', 'outbound').execute(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.thread_id).toBe(incoming.body.thread_id);
    expect(rows[0]?.reply_id).toBe(`rep_${n}`);
    expect(rows[0]?.sent_by_kind).toBe('staff');
    expect(rows[0]?.sent_by_id).toBe('usr_staff');
    expect(rows[0]?.source_module).toBe('inbox');
    expect(rows[0]?.source_id).toBe('ibc_1');
    expect(await h.runSends()).toEqual(['sent']);
    expect(h.mailer.sent[0]?.subject).toBe('Re: Question');
    expect(h.mailer.sent[0]?.inReplyTo).toBe('<q@example.com>');
    const queued = await outbox(database, EMAIL_EVENTS.messageQueued);
    expect(queued.map((one) => one.payload.reply_id)).toEqual([`rep_${n}`]);
  });

  it('starts a new thread when the reply names none, or one that is gone', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    await requestReply(database, ORG_A, {
      reply_id: `rep_new${n}`,
      conversation_id: 'ibc_2',
      channel: 'email',
      source_module: 'sms',
      source_thread_id: 'smt_1',
      contact_id: null,
      to: address(3),
      subject: 'From the team',
      body_text: 'Hello',
      author_id: 'usr_staff',
    });
    await requestReply(database, ORG_A, {
      reply_id: `rep_gone${n}`,
      conversation_id: 'ibc_3',
      channel: 'email',
      source_module: 'email',
      source_thread_id: 'emt_gone',
      contact_id: null,
      to: address(4),
      subject: null,
      body_text: 'Hello again',
      author_id: 'usr_staff',
    });
    await h.relay(['inbox']);
    const threads = await asEmail(database, (trx) =>
      trx.selectFrom('email.threads').select('counterpart').orderBy('counterpart').execute(),
    );
    expect(threads.map((one) => one.counterpart)).toEqual([address(3), address(4)]);
  });

  it("ignores replies for other channels, and emits email.reply.failed.v1 for one it can't write", async () => {
    await requestReply(database, ORG_A, {
      reply_id: `rep_sms${n}`,
      conversation_id: 'ibc_4',
      channel: 'sms',
      source_module: 'sms',
      source_thread_id: 'smt_1',
      to: '+14165550100',
      body_text: 'Hi',
    });
    // No mailbox: the reply can't go.
    await requestReply(database, ORG_A, {
      reply_id: `rep_nobox${n}`,
      conversation_id: 'ibc_5',
      channel: 'email',
      source_module: 'email',
      source_thread_id: null,
      to: address(5),
      body_text: 'Hi',
    });
    await h.relay(['inbox']);
    expect(await asEmail(database, (trx) => trx.selectFrom('email.messages').select('id').execute())).toEqual([]);
    const failed = await outbox(database, EMAIL_EVENTS.replyFailed);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.aggregate_id).toBe(`rep_nobox${n}`);
    expect(failed[0]?.payload).toMatchObject({ reply_id: `rep_nobox${n}`, conversation_id: 'ibc_5', code: 'conflict' });
  });

  it('sends a mail the EmailService wrote for another module the same way', async () => {
    await mailbox(h, ORG_A, 'hello@mail.maple.test');
    const queued = await send(h, ORG_A, {
      to: address(6),
      subject: 'Your appointment',
      bodyText: 'Tomorrow at 10.',
      sentBy: { kind: 'agent' },
      source: { module: 'appointments', id: 'apt_1' },
    });
    expect(await h.runSends()).toEqual(['sent']);
    const row = await asEmail(database, (trx) =>
      trx.selectFrom('email.messages').selectAll().where('id', '=', queued.messageId).executeTakeFirstOrThrow(),
    );
    expect([row.sent_by_kind, row.source_module, row.source_id]).toEqual(['agent', 'appointments', 'apt_1']);
  });
});
