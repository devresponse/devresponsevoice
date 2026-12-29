// Contact links from core's events (src/contacts.ts, src/consumers.ts): a contact created, changed,
// merged or deleted after somebody wrote sets, moves or clears the conversations' contact_id, through
// the event relay, as the old trigger on `contacts` did within one module.

import { createLogger } from '@devresponse/voice-core';
import { emit, inModule, withOrg } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  CONTACT_EVENTS,
  CONVERSATION_LINK_EVENTS,
  chatContactsConsumer,
  chatConversationLinksConsumer,
  consumers,
} from '../src/consumers.ts';
import { contactPayload } from '../src/contacts.ts';
import { CHAT_EVENTS } from '../src/events.ts';
import {
  addContact,
  asCore,
  clearChats,
  type Harness,
  harness,
  linkedContact,
  ORG_A,
  ORG_B,
  outbox,
  type TestIdentity,
} from './helpers.ts';

const database = useTestDatabase();
let h: Harness;
let n = 0;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
  n += 1;
});

/** A number and an address no other test uses. */
const phone = (i: number) => `+1416555${String(n * 10 + i).padStart(4, '0')}`;
const email = (i: number) => `ana${n}_${i}@example.test`;

function jobContext(): JobContext<unknown> {
  return {
    id: 'job_1',
    name: 'events.relay',
    data: {},
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger: createLogger({ write: () => {} }),
    db: database.db,
    send: sendNothing(),
    services: undefined,
  };
}

/** Publishes a core contact event, as core does, and runs the relay with chat's consumer. */
async function publish(
  type: (typeof CONTACT_EVENTS)[number],
  orgId: string,
  contactId: string,
  identities: readonly TestIdentity[],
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
          identities: identities.map((one) => ({
            kind: one.kind,
            value_norm: one.kind === 'email' ? one.value.toLowerCase() : one.value,
          })),
          ...(mergedInto === undefined ? {} : { merged_into_id: mergedInto }),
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
    modules: ['core'],
  });
  expect(result.held).toEqual([]);
}

/** Runs the relay over chat's own outbox, with chat's consumers. */
async function relayChat(): Promise<void> {
  await untilRelayable(database);
  const result = await relayOnce({
    db: database.db,
    consumers,
    job: jobContext(),
    failures: new Map(),
    modules: ['chat'],
  });
  expect(result.held).toEqual([]);
}

/** A website conversation whose visitor left their details. */
async function visitor(fields: { phone?: string; email?: string }, orgId = ORG_A): Promise<string> {
  const session = await h.start((await h.widget(orgId)).key);
  const res = await h.request('POST', '/chat/v1/requests', {
    token: session.session_token,
    body: { id: `q_${n}`, kind: 'message', name: 'Ana', text: 'Call me', ...fields },
  });
  expect(res.status).toBe(201);
  return session.conversation_id;
}

const updates = async (conversationId: string) =>
  (await outbox(database, CHAT_EVENTS.conversationUpdated))
    .filter((row) => row.aggregate_id === conversationId)
    .map((row) => row.payload.contact_id);

describe('the chat_contacts consumer', () => {
  it('takes the four contact events, as the chat module', () => {
    expect(chatContactsConsumer).toMatchObject({ consumer: 'chat_contacts', module: 'chat' });
    expect([...chatContactsConsumer.patterns]).toEqual([...CONTACT_EVENTS]);
    expect(contactPayload({ contact_id: 'con_1', identities: [{ kind: 'phone', value_norm: '+1' }, 'bad'] })).toEqual({
      contact_id: 'con_1',
      identities: [{ kind: 'phone', value_norm: '+1' }],
      merged_into_id: null,
    });
    expect(() => contactPayload({ identities: [] })).toThrow(TypeError);
  });

  it('links a conversation to a contact created later, by number before address', async () => {
    const id = await visitor({ phone: phone(1), email: email(1) });
    expect(await linkedContact(database, id)).toBeNull();
    const byAddress: TestIdentity[] = [{ kind: 'email', value: email(1) }];
    await addContact(database, ORG_A, `con_e${n}`, byAddress);
    await publish('core.contact.created.v1', ORG_A, `con_e${n}`, byAddress);
    expect(await linkedContact(database, id)).toBe(`con_e${n}`);
    const byNumber: TestIdentity[] = [{ kind: 'phone', value: phone(1) }];
    await addContact(database, ORG_A, `con_p${n}`, byNumber);
    await publish('core.contact.created.v1', ORG_A, `con_p${n}`, byNumber);
    expect(await linkedContact(database, id)).toBe(`con_p${n}`);
    expect(await updates(id)).toEqual([
      null, // the hand-off itself
      `con_e${n}`,
      `con_p${n}`,
    ]);
    // Applied again, nothing changes and nothing more is emitted.
    await publish('core.contact.created.v1', ORG_A, `con_p${n}`, byNumber);
    expect(await updates(id)).toHaveLength(3);
  });

  it("links a visitor who gives a number and an address to the number's contact, even when the address's contact came first", async () => {
    const byAddress: TestIdentity[] = [{ kind: 'email', value: email(6) }];
    const byNumber: TestIdentity[] = [{ kind: 'phone', value: phone(6) }];
    await addContact(database, ORG_A, `con_e${n}`, byAddress);
    await addContact(database, ORG_A, `con_p${n}`, byNumber);
    const id = await visitor({ phone: phone(6), email: email(6) });
    expect(await linkedContact(database, id)).toBe(`con_p${n}`);
    // A later event about the address's contact doesn't take the conversation from the number's.
    await publish('core.contact.updated.v1', ORG_A, `con_e${n}`, byAddress);
    expect(await linkedContact(database, id)).toBe(`con_p${n}`);
  });

  it("never links another organization's conversation", async () => {
    const theirs = await visitor({ phone: phone(2) }, ORG_B);
    const identities: TestIdentity[] = [{ kind: 'phone', value: phone(2) }];
    await addContact(database, ORG_A, `con_a${n}`, identities);
    await publish('core.contact.created.v1', ORG_A, `con_a${n}`, identities);
    expect(await linkedContact(database, theirs)).toBeNull();
  });

  it('moves the link when a number changes contact, and clears it when nobody has it any more', async () => {
    const id = await visitor({ phone: phone(3) });
    const identities: TestIdentity[] = [{ kind: 'phone', value: phone(3) }];
    await addContact(database, ORG_A, `con_old${n}`, identities);
    await publish('core.contact.created.v1', ORG_A, `con_old${n}`, identities);
    expect(await linkedContact(database, id)).toBe(`con_old${n}`);
    // Core gives the number to another contact: both contacts change.
    await asCore(database, (trx) =>
      trx.deleteFrom('core.contact_identities').where('contact_id', '=', `con_old${n}`).execute(),
    );
    await addContact(database, ORG_A, `con_new${n}`, identities);
    // Whichever event comes first finds core as it is now.
    await publish('core.contact.updated.v1', ORG_A, `con_old${n}`, []);
    expect(await linkedContact(database, id)).toBe(`con_new${n}`);
    await publish('core.contact.created.v1', ORG_A, `con_new${n}`, identities);
    expect(await linkedContact(database, id)).toBe(`con_new${n}`);
    expect((await updates(id)).slice(1)).toEqual([`con_old${n}`, `con_new${n}`]);
    // The number is taken off the contact.
    await asCore(database, (trx) =>
      trx.deleteFrom('core.contact_identities').where('contact_id', '=', `con_new${n}`).execute(),
    );
    await publish('core.contact.updated.v1', ORG_A, `con_new${n}`, []);
    expect(await linkedContact(database, id)).toBeNull();
  });

  it('follows a merge to the contact that stays', async () => {
    const id = await visitor({ email: email(4) });
    const identities: TestIdentity[] = [{ kind: 'email', value: email(4) }];
    await addContact(database, ORG_A, `con_lose${n}`, identities);
    await publish('core.contact.created.v1', ORG_A, `con_lose${n}`, identities);
    await addContact(database, ORG_A, `con_keep${n}`, []);
    // Whether core moves the identities first or not, the link ends at the contact that stays.
    await asCore(database, (trx) =>
      trx
        .updateTable('core.contacts')
        .set({ merged_into_id: `con_keep${n}` })
        .where('id', '=', `con_lose${n}`)
        .execute(),
    );
    await publish('core.contact.merged.v1', ORG_A, `con_lose${n}`, identities, `con_keep${n}`);
    expect(await linkedContact(database, id)).toBe(`con_keep${n}`);
  });

  it('lets a deleted contact go, and takes the next one the visitor matches', async () => {
    const id = await visitor({ phone: phone(5), email: email(5) });
    const byNumber: TestIdentity[] = [{ kind: 'phone', value: phone(5) }];
    const byAddress: TestIdentity[] = [{ kind: 'email', value: email(5) }];
    await addContact(database, ORG_A, `con_p${n}`, byNumber);
    await addContact(database, ORG_A, `con_e${n}`, byAddress);
    await publish('core.contact.created.v1', ORG_A, `con_p${n}`, byNumber);
    expect(await linkedContact(database, id)).toBe(`con_p${n}`);
    await asCore(database, (trx) => trx.deleteFrom('core.contacts').where('id', '=', `con_p${n}`).execute());
    // The foreign key let go at once; the event links the next contact, and tells the inbox.
    expect(await linkedContact(database, id)).toBeNull();
    await publish('core.contact.deleted.v1', ORG_A, `con_p${n}`, byNumber);
    expect(await linkedContact(database, id)).toBe(`con_e${n}`);
    expect((await updates(id)).at(-1)).toBe(`con_e${n}`);
  });

  it('links a messaging app conversation by the account the person writes from', async () => {
    const account = h.app.addAccount('key_maple', 'maple').id;
    const widget = await h.widget();
    await h.as(ORG_A, 'POST', '/v1/chat/channels', { kind: 'telegram', widget_id: widget.id, key: 'key_maple' });
    const person = `person_${n}`;
    const request = h.app.message(account, { conversation: person, text: 'Hello' });
    expect((await h.send(new URL(request.url).pathname, request.headers, request.body)).status).toBe(200);
    const [conversation] = (await h.as(ORG_A, 'GET', '/v1/chat/conversations')).body.items;
    expect(await linkedContact(database, conversation.id)).toBeNull();
    const identities: TestIdentity[] = [{ kind: 'telegram', value: person }];
    await addContact(database, ORG_A, `con_tg${n}`, identities);
    await publish('core.contact.created.v1', ORG_A, `con_tg${n}`, identities);
    expect(await linkedContact(database, conversation.id)).toBe(`con_tg${n}`);
  });

  it("links a conversation whose details were written while core added the contact, on the conversation's own event", async () => {
    expect(chatConversationLinksConsumer).toMatchObject({ consumer: 'chat_conversation_links', module: 'chat' });
    expect([...chatConversationLinksConsumer.patterns]).toEqual([...CONVERSATION_LINK_EVENTS]);
    const session = await h.start((await h.widget()).key);
    // The request's transaction stops right before it commits, after it read core and found no contact.
    let reached!: () => void;
    let release!: () => void;
    const atCommit = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = h.services.jobs.send;
    h.services.jobs.send = async (job, data, options) => {
      reached();
      await held;
      return send(job, data, options);
    };
    const asked = h.request('POST', '/chat/v1/requests', {
      token: session.session_token,
      body: { id: `q_race${n}`, kind: 'message', name: 'Ana', text: 'Call me', phone: phone(8) },
    });
    await atCommit;
    // Meanwhile core adds the contact, and its event is applied before the conversation commits.
    const identities: TestIdentity[] = [{ kind: 'phone', value: phone(8) }];
    await addContact(database, ORG_A, `con_race${n}`, identities);
    await publish('core.contact.created.v1', ORG_A, `con_race${n}`, identities);
    release();
    expect((await asked).status).toBe(201);
    // Neither side saw the other (review item 26).
    expect(await linkedContact(database, session.conversation_id)).toBeNull();
    // The conversation's own event, applied once it committed, links it, and says so.
    await relayChat();
    expect(await linkedContact(database, session.conversation_id)).toBe(`con_race${n}`);
    expect((await updates(session.conversation_id)).at(-1)).toBe(`con_race${n}`);
    // That event's own run changes nothing more.
    const emitted = (await updates(session.conversation_id)).length;
    await relayChat();
    expect(await updates(session.conversation_id)).toHaveLength(emitted);
  });

  it('links a new conversation at once to the contact core already has', async () => {
    const identities: TestIdentity[] = [{ kind: 'phone', value: phone(7) }];
    await addContact(database, ORG_A, `con_now${n}`, identities);
    const id = await visitor({ phone: phone(7) });
    expect(await linkedContact(database, id)).toBe(`con_now${n}`);
  });
});
