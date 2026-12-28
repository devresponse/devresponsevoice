// The team in a conversation (design 21.1 level 3; contracts Q276): offers, requests, replies, who
// answers, and the emails that tell staff.

import type { ChatPublicMessages, ChatSession } from '@devresponse/voice-contracts';
import { chatPhone } from '@devresponse/voice-contracts';
import { orgDb, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { ChatTables } from '../src/tables.ts';
import { sendStaffEmail, staffEmailJob, WAITING_EMAIL_AFTER_MS, wantedRequest } from '../src/team.ts';
import { WORDS } from '../src/texts.ts';
import { clearChats, type Harness, harness, infoOf, ORG_A, ORG_B, textOf } from './helpers.ts';

const database = useTestDatabase();
const HOUR = 3_600_000;
let h: Harness;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
  h.people.setPeople(ORG_A, 'call_readers', [{ userId: 'usr_1', email: 'staff@example.test', name: 'Staff' }]);
});

let asked = 0;
async function request(session: ChatSession, fields: Record<string, unknown> = {}) {
  asked += 1;
  const res = await h.request('POST', '/chat/v1/requests', {
    token: session.session_token,
    body: { id: `q_${asked}`, kind: 'message', name: 'Ana', email: 'ana@example.test', text: 'Call me', ...fields },
  });
  return { status: res.status, body: (await res.json()) as ChatPublicMessages };
}
async function read(session: ChatSession): Promise<ChatPublicMessages> {
  const res = await h.request('GET', '/chat/v1/messages', { token: session.session_token });
  return (await res.json()) as ChatPublicMessages;
}
const conversation = async (session: ChatSession) =>
  (await h.as(ORG_A, 'GET', `/v1/chat/conversations/${session.conversation_id}`)).body;
/** Runs the last staff email that was queued. */
const email = () => {
  const job = h.jobs.filter((one) => one.name === 'chat.staff_email').at(-1);
  return sendStaffEmail(h.services, staffEmailJob.data.parse(job?.data), 'https://voice.example.test');
};

describe('what a visitor wants from the team', () => {
  it('knows who asks for a person or an appointment, in English and French', () => {
    const cases: Array<[string, 'message' | 'appointment' | null]> = [
      ['Can I talk to a real person?', 'message'],
      ['Can I leave a message?', 'message'],
      ['Please call me back', 'message'],
      ['Je voudrais parler à quelqu’un', 'message'],
      ['Puis-je parler avec votre équipe ?', 'message'],
      ['Pouvez-vous me rappeler ?', 'message'],
      ["I'd like to book an appointment", 'appointment'],
      ['Can I schedule a visit for Friday?', 'appointment'],
      ['Je veux prendre un rendez-vous', 'appointment'],
      ['How long does an appointment take?', null],
      ['Do you speak French?', null],
      ['Je veux parler à propos des prix', null],
      ['What do you call this treatment?', null],
      ['When are you open?', null],
    ];
    expect(cases.map(([text]) => [text, wantedRequest(text)])).toEqual(cases);
  });

  it('offers the form, without asking the model for a person', async () => {
    const session = await h.start((await h.widget()).key);
    const person = await h.say(session, 'Can I talk to a person?');
    expect(textOf(person)).toBe(WORDS.en.offerMessage);
    expect(infoOf(person)).toEqual({ answeredBy: 'instant', sources: [], offer: 'message' });
    expect((await h.as(ORG_A, 'GET', '/v1/chat/usage')).body.ai_replies).toBe(0);
    expect(infoOf(await h.say(session, 'I want to book an appointment'))).toMatchObject({
      answeredBy: 'ai',
      offer: 'appointment',
    });
    const instant = await h.start((await h.widget(ORG_A, { answer_level: 'instant' })).key);
    expect(textOf(await h.say(instant, 'I want to book an appointment'))).toBe(WORDS.en.offerAppointment);
  });
});

describe('POST /chat/v1/requests', () => {
  it('reads a phone number as people write it', () => {
    expect(['(416) 555-0100', '1 416 555 0100', '+33 1 23 45 67 89', '555-0100', 'none'].map(chatPhone)).toEqual([
      '+14165550100',
      '+14165550100',
      '+33123456789',
      null,
      null,
    ]);
  });

  it('keeps an appointment request as a message, thanks the visitor and emails the team no details', async () => {
    const session = await h.start((await h.widget()).key);
    const sent = await request(session, {
      kind: 'appointment',
      phone: '(416) 555-0100',
      service: 'Cleaning',
      preferred_time: 'Friday morning',
      text: '',
    });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ answering: 'agent', waiting: true });
    expect(sent.body.items).toMatchObject([
      { seq: 1, sender: 'visitor', text: 'I would like an appointment.\nFor: Cleaning\nWhen: Friday morning' },
      { seq: 2, sender: 'agent', text: WORDS.en.appointmentSent },
    ]);
    expect(h.messageService.messagesOf(ORG_A)).toMatchObject([
      {
        source: 'chat',
        conversationId: session.conversation_id,
        name: 'Ana',
        callbackNumber: '+14165550100',
        email: 'ana@example.test',
        callback: 'not_requested',
      },
    ]);
    expect(await conversation(session)).toMatchObject({
      answering: 'agent',
      waiting_since: h.clock.now().toISOString(),
      visitor_name: 'Ana',
      visitor_phone: '+14165550100',
      visitor_email: 'ana@example.test',
    });
    expect(await email()).toBe('sent');
    const [mail] = h.mailer.sent;
    expect(mail).toMatchObject({ to: ['staff@example.test'], subject: 'A chat visitor asks for an appointment' });
    expect(mail?.text).toContain(`https://voice.example.test/chats/${session.conversation_id}`);
    expect(JSON.stringify(mail)).not.toMatch(/Ana|416|Friday/);
    // The assistant goes on answering until the team writes.
    expect(textOf(await h.say(session, 'Do you sell gift cards?'))).not.toBe('');
  });

  it("links the conversation to the organization's own contact, by number and then by address", async () => {
    const add = (org: typeof ORG_A, id: string, e164: string | null, address: string | null) =>
      withOrg(database.db, org, (tx) =>
        orgDb(tx).insertInto('contacts').values({ id, org_id: org, e164, email: address }).execute(),
      );
    await add(ORG_A, 'con_link_phone', '+14165550100', null);
    await add(ORG_A, 'con_link_email', '+14165550101', 'Ana@Example.test');
    await add(ORG_B, 'con_link_other', '+14165550109', 'other@example.test');
    const linked = async (session: ChatSession) =>
      (
        await withOrg(database.db, ORG_A, (tx) =>
          orgDb<ChatTables & VoiceDatabase>(tx)
            .selectFrom('chat_conversations')
            .select('contact_id')
            .where('id', '=', session.conversation_id)
            .executeTakeFirstOrThrow(),
        )
      ).contact_id;
    const { key } = await h.widget();
    const known = await h.start(key);
    expect(await linked(known)).toBeNull();
    await request(known);
    expect(await linked(known)).toBe('con_link_email');
    // The number decides when the two belong to different contacts.
    const sent = await request(known, { phone: '(416) 555-0100' });
    expect(await linked(known)).toBe('con_link_phone');
    expect(JSON.stringify(sent.body)).not.toContain('con_link');
    const stranger = await h.start(key);
    await request(stranger, { phone: '(416) 555-0109', email: 'other@example.test' });
    expect(await linked(stranger)).toBeNull();
  });

  it('refuses one without a way to reach the visitor or without words, one sent twice, and the sixth', async () => {
    const session = await h.start((await h.widget()).key);
    for (const wrong of [
      { email: undefined },
      { email: 'nobody' },
      { phone: '12' },
      { text: ' ' },
      { name: '' },
      { kind: 'appointment' },
    ]) {
      expect([wrong, (await request(session, wrong)).status]).toEqual([wrong, 422]);
    }
    expect((await request(session, { id: 'same' })).status).toBe(201);
    expect((await request(session, { id: 'same' })).status).toBe(409);
    for (let left = 4; left > 0; left -= 1) expect((await request(session)).status).toBe(201);
    expect((await request(session)).status).toBe(429);
    expect(h.messageService.messagesOf(ORG_A)).toHaveLength(5);
  });
});

describe('the team answers', () => {
  const path = (session: ChatSession, rest = '') => `/v1/chat/conversations/${session.conversation_id}${rest}`;

  it('stops the assistant once it writes, until it hands the conversation back', async () => {
    const session = await h.start((await h.widget()).key);
    await request(session);
    const waiting = async () => (await h.as(ORG_A, 'GET', '/v1/chat/conversations?waiting=true')).body.items.length;
    expect(await waiting()).toBe(1);
    const replied = await h.as(ORG_A, 'POST', path(session, '/messages'), { text: 'Hi Ana, this is Sam.' });
    expect(replied.status).toBe(201);
    expect(replied.body).toMatchObject({ seq: 3, sender: 'staff', author_id: `usr_${ORG_A}` });
    expect(await waiting()).toBe(0);
    const seen = await read(session);
    expect(seen).toMatchObject({ answering: 'staff', waiting: false });
    expect(seen.items.at(-1)).toMatchObject({ sender: 'staff', text: 'Hi Ana, this is Sam.' });

    h.clock.advance(60_000);
    const events = await h.say(session, 'Do you sell gift cards?');
    expect(events.map((event) => event.type)).toEqual(['RUN_STARTED', 'RUN_FINISHED']);
    expect((await conversation(session)).waiting_since).toBe(h.clock.now().toISOString());
    const job = h.jobs.at(-1);
    expect(job?.startAfter?.getTime()).toBe(h.clock.now().getTime() + WAITING_EMAIL_AFTER_MS);
    // A second message while they wait queues no second email.
    const queued = h.jobs.length;
    await h.say(session, 'Hello?');
    expect(h.jobs.length).toBe(queued);
    expect(await email()).toBe('sent');

    const back = await h.as(ORG_A, 'PATCH', path(session), { answering: 'agent' });
    expect(back.body).toMatchObject({ answering: 'agent', waiting_since: null });
    expect(await email()).toBe('answered');
    expect(textOf(await h.say(session, 'Do you sell gift cards?'))).not.toBe('');
  });

  it('lets the assistant answer again a day after the team last wrote', async () => {
    const session = await h.start((await h.widget()).key);
    await h.say(session, 'Do you sell gift cards?');
    await h.as(ORG_A, 'PATCH', path(session), { answering: 'staff' });
    h.clock.advance(23 * HOUR);
    expect(textOf(await h.say(session, 'Do you sell gift cards?'))).toBe('');
    h.clock.advance(HOUR);
    expect((await read(session)).answering).toBe('agent');
    expect(textOf(await h.say(session, 'Do you sell gift cards?'))).not.toBe('');
    expect((await conversation(session)).answering).toBe('agent');
  });

  it("refuses a reply nobody can read, and another organization's", async () => {
    const session = await h.start((await h.widget()).key);
    await h.say(session, 'Do you sell gift cards?');
    expect((await h.as(ORG_B, 'POST', path(session, '/messages'), { text: 'Hi' })).status).toBe(404);
    expect((await h.as(ORG_B, 'PATCH', path(session), { answering: 'staff' })).status).toBe(404);
    h.clock.advance(31 * 24 * HOUR);
    expect((await h.as(ORG_A, 'POST', path(session, '/messages'), { text: 'Hi' })).status).toBe(409);
  });
});

describe('POST /chat/v1/messages/{id}/rating', () => {
  it('keeps what the visitor says of an answer in their own chat, and lists the unhelpful ones', async () => {
    const widget = await h.widget();
    const session = await h.start(widget.key);
    await h.say(session, 'Do you sell gift cards?');
    const [question, answer] = (await read(session)).items;
    const rate = async (by: ChatSession, id: string | undefined, helpful: unknown) =>
      (await h.request('POST', `/chat/v1/messages/${id}/rating`, { token: by.session_token, body: { helpful } }))
        .status;
    expect(await rate(session, answer?.id, false)).toBe(204);
    expect((await read(session)).items[1]?.helpful).toBe(false);
    const unhelpful = async () => (await h.as(ORG_A, 'GET', '/v1/chat/conversations?unhelpful=true')).body.items.length;
    expect(await unhelpful()).toBe(1);
    expect((await conversation(session)).messages[1].helpful).toBe(false);
    expect(await rate(session, answer?.id, null)).toBe(204);
    expect(await unhelpful()).toBe(0);
    expect(await rate(session, question?.id, true)).toBe(404);
    expect(await rate(await h.start(widget.key), answer?.id, true)).toBe(404);
  });
});
