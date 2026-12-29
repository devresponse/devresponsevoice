// The sms module's consumers (src/consumers.ts), through the event relay: `sms_contacts` keeps each
// thread's contact as core gives its number, and `sms_inbox_replies` sends a staff reply the inbox
// asked for on a text thread, once.

import { emit, inModule, withOrg } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { CONTACT_EVENTS, consumers, smsContactsConsumer, smsInboxRepliesConsumer } from '../src/consumers.ts';
import { contactPayload } from '../src/contacts.ts';
import { SMS_EVENTS } from '../src/events.ts';
import {
  addContact,
  asCore,
  clearSms,
  holdNumbers,
  messages,
  NUMBER_A,
  ORG_A,
  ORG_B,
  OTHER,
  outbox,
  seedOrgs,
  threads,
  type World,
  world,
} from './helpers.ts';

const database = useTestDatabase();
let w: World;
let n = 0;

beforeAll(async () => {
  await database.ready();
  await seedOrgs(database);
});

beforeEach(async () => {
  await clearSms(database);
  w = world(database);
  await holdNumbers(w);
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
    logger: w.services.logger,
    db: database.db,
    send: sendNothing(),
    services: w.services,
  };
}

async function relay(module: 'core' | 'inbox'): Promise<void> {
  await untilRelayable(database);
  const result = await relayOnce({
    db: database.db,
    consumers,
    job: jobContext(),
    failures: new Map(),
    modules: [module],
  });
  expect(result.held).toEqual([]);
}

/** Publishes a core contact event, as core does, and runs the relay. */
async function publish(
  type: (typeof CONTACT_EVENTS)[number],
  orgId: string,
  contactId: string,
  phones: readonly string[],
  mergedInto?: string,
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'core', () =>
      emit(tx, {
        type,
        aggregateType: 'contact',
        aggregateId: contactId,
        aggregateVersion: 1,
        payload: {
          contact_id: contactId,
          identities: phones.map((value) => ({ kind: 'phone', value_norm: value })),
          ...(mergedInto === undefined ? {} : { merged_into_id: mergedInto }),
        },
      }),
    ),
  );
  await relay('core');
}

const linked = async () => (await threads(database))[0]?.contact_id ?? null;
const threadUpdates = async () =>
  (await outbox(database, SMS_EVENTS.threadUpdated)).map((row) => row.payload.contact_id);

describe('the sms_contacts consumer', () => {
  it('takes the four contact events, as the sms module', () => {
    expect(smsContactsConsumer).toMatchObject({ consumer: 'sms_contacts', module: 'sms' });
    expect([...smsContactsConsumer.patterns]).toEqual([...CONTACT_EVENTS]);
    expect(contactPayload({ contact_id: 'con_1', identities: [{ kind: 'phone', value_norm: '+1' }, 'bad'] })).toEqual({
      contact_id: 'con_1',
      identities: [{ kind: 'phone', value_norm: '+1' }],
      merged_into_id: null,
    });
    expect(() => contactPayload({ identities: [] })).toThrow(TypeError);
  });

  it('links a thread to a contact created later, once', async () => {
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi' });
    expect(await linked()).toBeNull();
    await addContact(database, ORG_A, `con_new${n}`, [OTHER]);
    await publish('core.contact.created.v1', ORG_A, `con_new${n}`, [OTHER]);
    expect(await linked()).toBe(`con_new${n}`);
    await publish('core.contact.created.v1', ORG_A, `con_new${n}`, [OTHER]);
    expect(await threadUpdates()).toEqual([null, `con_new${n}`]);
  });

  it('moves the link when the number changes contact, and clears it when nobody has it', async () => {
    await addContact(database, ORG_A, `con_old${n}`, [OTHER]);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi' });
    expect(await linked()).toBe(`con_old${n}`);
    await asCore(database, ORG_A, (trx) =>
      trx.deleteFrom('core.contact_identities').where('contact_id', '=', `con_old${n}`).execute(),
    );
    await addContact(database, ORG_A, `con_next${n}`, [OTHER]);
    await publish('core.contact.updated.v1', ORG_A, `con_old${n}`, []);
    expect(await linked()).toBe(`con_next${n}`);
    await asCore(database, ORG_A, (trx) =>
      trx.deleteFrom('core.contact_identities').where('contact_id', '=', `con_next${n}`).execute(),
    );
    await publish('core.contact.updated.v1', ORG_A, `con_next${n}`, []);
    expect(await linked()).toBeNull();
  });

  it('follows a merge to the contact that stays', async () => {
    await addContact(database, ORG_A, `con_lose${n}`, [OTHER]);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi' });
    await addContact(database, ORG_A, `con_keep${n}`, []);
    await asCore(database, ORG_A, (trx) =>
      trx
        .updateTable('core.contacts')
        .set({ merged_into_id: `con_keep${n}` })
        .where('id', '=', `con_lose${n}`)
        .execute(),
    );
    await publish('core.contact.merged.v1', ORG_A, `con_lose${n}`, [OTHER], `con_keep${n}`);
    expect(await linked()).toBe(`con_keep${n}`);
  });

  it('unlinks a deleted contact and tells the inbox', async () => {
    await addContact(database, ORG_A, `con_gone${n}`, [OTHER]);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi' });
    await asCore(database, ORG_A, async (trx) => {
      await trx.deleteFrom('core.contact_identities').where('contact_id', '=', `con_gone${n}`).execute();
      await trx.deleteFrom('core.contacts').where('id', '=', `con_gone${n}`).execute();
    });
    const before = (await threadUpdates()).length;
    await publish('core.contact.deleted.v1', ORG_A, `con_gone${n}`, [OTHER]);
    expect(await linked()).toBeNull();
    expect((await threadUpdates()).length).toBe(before + 1);
    expect((await threadUpdates()).at(-1)).toBeNull();
  });

  it("never links another organization's thread", async () => {
    await w.receive({ to: '+15145550132', from: OTHER, body: 'Hi' });
    await addContact(database, ORG_A, `con_a${n}`, [OTHER]);
    await publish('core.contact.created.v1', ORG_A, `con_a${n}`, [OTHER]);
    expect((await threads(database))[0]).toMatchObject({ org_id: ORG_B, contact_id: null });
  });
});

describe('the sms_inbox_replies consumer', () => {
  async function requestReply(orgId: string, fields: Record<string, unknown>): Promise<void> {
    await withOrg(database.db, orgId, (tx) =>
      inModule(tx, 'inbox', () =>
        emit(tx, {
          type: 'inbox.reply.requested.v1',
          aggregateType: 'inbox_reply',
          aggregateId: String(fields.reply_id),
          aggregateVersion: 1,
          payload: { channel: 'sms', body_text: 'We open at 9.', author_id: 'usr_staff', ...fields },
        }),
      ),
    );
    await relay('inbox');
  }

  it('takes the inbox reply requests, as the sms module', () => {
    expect(smsInboxRepliesConsumer).toMatchObject({ consumer: 'sms_inbox_replies', module: 'sms' });
    expect([...smsInboxRepliesConsumer.patterns]).toEqual(['inbox.reply.requested.v1']);
  });

  it("queues the reply on the thread's numbers, by its staff author, once", async () => {
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'When do you open?' });
    const [thread] = await threads(database);
    const fields = { reply_id: `rpl_${n}`, source_module: 'sms', source_thread_id: thread?.id };
    await requestReply(ORG_A, fields);
    const reply = (await messages(database)).find((row) => row.direction === 'outbound');
    expect(reply).toMatchObject({
      thread_id: thread?.id,
      body: 'We open at 9.',
      status: 'queued',
      purpose: 'reply',
      sent_by_kind: 'staff',
      sent_by_id: 'usr_staff',
      source_module: 'inbox',
      source_id: `rpl_${n}`,
    });
    expect(w.jobs).toEqual([{ name: 'sms.send', data: { orgId: ORG_A, messageId: reply?.id }, inTx: true }]);
    const queued = await outbox(database, SMS_EVENTS.messageQueued);
    expect(queued.at(-1)?.payload).toMatchObject({ reply_id: `rpl_${n}`, from: NUMBER_A, to: OTHER });
    // The same reply asked for again (a new event with the same reply ID) sends nothing more.
    await requestReply(ORG_A, fields);
    expect((await messages(database)).filter((row) => row.direction === 'outbound')).toHaveLength(1);
    expect(w.jobs).toHaveLength(1);
  });

  it('skips a reply on another channel, an empty one, or one with no thread here', async () => {
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Hi' });
    const [thread] = await threads(database);
    await requestReply(ORG_A, { reply_id: `rpl_mail${n}`, channel: 'email', source_thread_id: thread?.id });
    await requestReply(ORG_A, { reply_id: `rpl_empty${n}`, source_thread_id: thread?.id, body_text: '  ' });
    await requestReply(ORG_A, { reply_id: `rpl_none${n}`, source_thread_id: 'smt_missing' });
    // Another organization's thread is no thread here.
    await requestReply(ORG_B, { reply_id: `rpl_theirs${n}`, source_thread_id: thread?.id });
    expect((await messages(database)).filter((row) => row.direction === 'outbound')).toEqual([]);
    expect(w.lines.filter((line) => line.msg === 'sms.inbox_reply_no_thread')).toHaveLength(2);
    expect(w.lines.filter((line) => line.msg === 'sms.inbox_reply_empty')).toHaveLength(1);
  });
});
