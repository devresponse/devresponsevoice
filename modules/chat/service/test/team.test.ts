// The team in a conversation (design 21.1 level 3; contracts Q276): offers, requests, replies, who
// answers, and the emails that tell staff.

import type { ChatPublicMessages, ChatSession } from '@devresponse/voice-contracts';
import { chatPhone } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sendStaffEmail, staffEmailJob, WAITING_EMAIL_AFTER_MS, wantedRequest } from '../src/team.ts';
import { WORDS } from '../src/texts.ts';
import {
  addContact,
  clearChats,
  eventsOf,
  type Harness,
  harness,
  infoOf,
  linkedContact,
  ORG_A,
  ORG_B,
  rows,
  runInput,
  textOf,
} from './helpers.ts';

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
    const [handoff] = await rows(database, 'chat.handoff_requests');
    expect(await rows(database, 'chat.handoff_requests')).toMatchObject([
      {
        org_id: ORG_A,
        conversation_id: session.conversation_id,
        contact_id: null,
        name: 'Ana',
        phone: '+14165550100',
        email: 'ana@example.test',
        body: 'I would like an appointment.\nFor: Cleaning\nWhen: Friday morning',
        urgent: false,
        handled_at: null,
      },
    ]);
    expect(handoff?.id).toMatch(/^msg_/);
    // Published as the messages service did: the team's list of messages and its webhooks hear of it.
    expect(h.events.ofType('message.created').map((event) => event.data)).toEqual([
      { message_id: handoff?.id, call_id: null, urgent: false, callback_task_id: null },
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
    await addContact(database, ORG_A, 'con_link_phone', [{ kind: 'phone', value: '+14165550100' }]);
    await addContact(database, ORG_A, 'con_link_email', [
      { kind: 'phone', value: '+14165550101' },
      { kind: 'email', value: 'Ana@Example.test' },
    ]);
    await addContact(database, ORG_B, 'con_link_other', [
      { kind: 'phone', value: '+14165550109' },
      { kind: 'email', value: 'other@example.test' },
    ]);
    const linked = (session: ChatSession) => linkedContact(database, session.conversation_id);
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
    expect(await rows(database, 'chat.handoff_requests')).toHaveLength(5);
    expect(h.events.ofType('message.created')).toHaveLength(5);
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

  it("keeps a visitor's message written while the team answers, and queues the waiting email in it", async () => {
    const session = await h.start((await h.widget()).key);
    await h.say(session, 'Do you sell gift cards?');
    expect((await h.as(ORG_A, 'POST', path(session, '/messages'), { text: 'Yes, from $25.' })).status).toBe(201);
    h.clock.advance(60_000);
    // Queued in the request's transaction, inside the chat module (review item 4: it was a 500).
    const res = await h.request('POST', '/chat/v1/messages', {
      token: session.session_token,
      body: runInput(session.conversation_id, 'Can I buy one online?', 'm_while_staff'),
    });
    expect(res.status).toBe(200);
    expect(eventsOf(await res.text()).map((event) => event.type)).toEqual(['RUN_STARTED', 'RUN_FINISHED']);
    expect((await read(session)).items.at(-1)).toMatchObject({ sender: 'visitor', text: 'Can I buy one online?' });
    expect(h.jobs.filter((job) => job.name === 'chat.staff_email').at(-1)?.data).toMatchObject({
      why: 'waiting',
      at: h.clock.now().toISOString(),
    });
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
