// `/v1/dashboard` (10.4 "Dashboard"; NF-21; QUESTIONS.md Q35): every total against rows put there one by
// one, days cut in the organization's time zone, the previous span cut at the same time of day, sections
// kept from a token that may not read their lists, and one organization kept from another.

import type { KitCaller } from '@devresponse/voice-contracts';
import type { ModuleName } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { type RawBuilder, sql } from 'kysely';
import { caller, type TestApi, testApi } from './api-harness.ts';
import { asOrg, asPlatform, ManualClock } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_dash_a';
const OTHER = 'org_dash_b';
/** Wednesday 9 December 2026, 10:00 in Toronto: 7 days start on Thursday 3 December. */
const clock = new ManualClock('2026-12-09T15:00:00Z');
const NOW = clock.now();
const ALL = ['voice.calls.read', 'voice.agents.manage', 'voice.outbound.manage', 'voice.knowledge.manage'] as const;

const CALLERS: Record<string, KitCaller> = {
  owner: caller([...ALL], ORG, NOW),
  reader: caller(['voice.calls.read'], ORG, NOW),
  editor: caller(['voice.knowledge.manage'], ORG, NOW),
  billing: caller(['voice.billing.read'], ORG, NOW),
  other: caller([...ALL], OTHER, NOW),
};
let api: TestApi;

/** Runs raw statements in the organization as one module (each module's rows go in as that module). */
const run = (module: ModuleName, ...queries: RawBuilder<unknown>[]) =>
  asOrg(database, ORG, module, async (db) => {
    for (const query of queries) await query.execute(db);
  });

let made = 0;
const id = (prefix: string) => `${prefix}_dash_${++made}`;

function call(
  at: string,
  more: { from?: string | null; outcome?: string | null; answered?: boolean; direction?: string } = {},
) {
  const { from = '+15145550122', outcome = 'completed', answered = true, direction = 'inbound' } = more;
  return sql`INSERT INTO calls.calls (id, org_id, agent_id, direction, from_number, to_number, engine, carrier, status, outcome,
      started_at, answered_at, ended_at, billed_seconds, task_id)
    VALUES (${id('call')}, ${ORG}, 'agt_dash_a', ${direction}, ${from}, '+15145550111', 'gpt-live', 'twilio', 'ended',
      ${outcome}, ${at}, ${answered ? at : null}, ${outcome === null ? null : at}, ${answered ? 60 : 0},
      ${direction === 'outbound' ? 'tsk_dash_1' : null})`;
}

function chat(
  chatId: string,
  at: string,
  more: { page?: string; name?: string; waiting?: boolean; language?: string } = {},
) {
  return sql`INSERT INTO chat.conversations (id, org_id, widget_id, session_hash, session_expires_at, language, page_url,
      last_message_at, created_at, visitor_name, waiting_since, answering)
    VALUES (${chatId}, ${ORG}, 'wgt_dash_a', decode(md5(${chatId}), 'hex'), ${at}, ${more.language ?? 'en'}, ${more.page ?? null},
      ${at}, ${at}, ${more.name ?? null}, ${more.waiting ? at : null}, ${more.waiting ? 'staff' : 'agent'})`;
}

const line = (
  chatId: string,
  seq: number,
  sender: string,
  text: string,
  answeredBy: string | null = null,
  helpful: boolean | null = null,
) => sql`INSERT INTO chat.messages (id, org_id, conversation_id, seq, sender, text, answered_by, helpful)
  VALUES (${id('msg')}, ${ORG}, ${chatId}, ${seq}, ${sender}, ${text}, ${answeredBy}, ${helpful})`;

/** A message taken on a call (calls.callback_requests): the old `messages` row with source `call`. */
function message(at: string, more: { callback?: string; urgent?: boolean; handled?: boolean } = {}) {
  return sql`INSERT INTO calls.callback_requests (id, org_id, call_id, body, callback, urgent, handled_at, created_at)
    VALUES (${id('mes')}, ${ORG}, 'call_dash_1', 'Please call me.', ${more.callback ?? 'not_requested'}, ${more.urgent ?? false},
      ${more.handled ? at : null}, ${at})`;
}

/** A safety-net voicemail, imported (calls.voicemails): the old `messages` row with source `voicemail`. */
const voicemail = (
  at: string,
) => sql`INSERT INTO calls.voicemails (id, org_id, source, from_number, received_at, imported_at, created_at)
  VALUES (${id('mes')}, ${ORG}, 'safety_net', '+15145550122', ${at}, ${at}, ${at})`;

/** A chat hand-off (chat.handoff_requests): the old `messages` row with source `chat`. */
const handoff = (
  at: string,
  chatId: string,
) => sql`INSERT INTO chat.handoff_requests (id, org_id, conversation_id, email, body, created_at)
  VALUES (${id('hof')}, ${ORG}, ${chatId}, 'visitor@example.com', 'Please call me.', ${at})`;

const text = (at: string, status: string, purpose: string | null = null) =>
  sql`INSERT INTO sms.messages (id, org_id, thread_id, direction, body, status, carrier, purpose, sent_by_kind, occurred_at)
    VALUES (${id('sms')}, ${ORG}, 'smt_dash_1', ${status === 'received' ? 'inbound' : 'outbound'}, 'Hi', ${status}, 'twilio',
      ${purpose}, ${purpose === null ? null : 'staff'}, ${at})`;

const email = (at: string, status: string) => {
  const mail = id('eml');
  return sql`INSERT INTO email.messages (id, org_id, thread_id, mailbox_id, direction, message_id_header, from_address, status, occurred_at)
    VALUES (${mail}, ${ORG}, 'emt_dash_1', 'mbx_dash_1', ${['received', 'spam'].includes(status) ? 'inbound' : 'outbound'},
      ${`<${mail}@example.com>`}, 'ana@example.com', ${status}, ${at})`;
};

/** An inbox conversation from its items, `channel kind` each, oldest first; `!` marks one that asks for action. */
const conversation = (name: string, status: string, ...items: string[]) => [
  sql`INSERT INTO inbox.conversations (id, org_id, identity_key, status, snoozed_until)
    VALUES (${name}, ${ORG}, ${`email:${name}@example.com`}, ${status}, ${status === 'snoozed' ? '2026-12-20T15:00:00Z' : null})`,
  ...items.map((item, at) => {
    const [channel, kind] = item.replace('!', '').split(' ');
    const itemId = id('itm');
    return sql`SELECT inbox.upsert_item(${itemId}, ${ORG}, ${name}, ${`2026-12-08T15:0${at}:00Z`}::timestamptz, ${channel}, ${kind},
      'calls', ${itemId}, ${name}, 1, 'contact', p_needs_action => ${item.endsWith('!')})`;
  }),
];

const appointment = (
  at: string,
  startsAt: string,
  status: string,
  service: string,
) => sql`INSERT INTO appointments.appointments
    (id, org_id, contact_id, service_id, name, starts_at, ends_at, status, created_at)
  VALUES (${id('apt')}, ${ORG}, 'con_dash_a', ${service}, 'Jane', ${startsAt}, ${startsAt}::timestamptz + interval '1 hour',
    ${status}, ${at})`;

const fact = (factId: string, kind: string, payload: unknown) =>
  sql`INSERT INTO knowledge.facts (id, org_id, kind, payload) VALUES (${factId}, ${ORG}, ${kind}, ${JSON.stringify(payload)})`;

/**
 * Whether knowledge.facts takes a closure. The dashboard reads closures there (as the knowledge
 * service writes them), but the knowledge baseline's kind check does not list `closure` yet: until it
 * does, the closed Monday counts as open.
 */
let closuresStored = false;

beforeAll(async () => {
  await database.seedOrg(ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await database.seedOrg(OTHER, { name: 'Beta', timezone: 'America/Toronto' });
  const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => ({ day, opens: '09:00', closes: '17:00' }));
  const upload = (uploadId: string) => sql`INSERT INTO core.uploads (id, org_id, kind, file_name, declared_type,
      declared_size_bytes, staging_key, storage_id, status, expires_at)
    VALUES (${uploadId}, ${ORG}, 'knowledge_document', 'doc.pdf', 'application/pdf', 10, ${`staging/${uploadId}`}, 'r2',
      'pending', ${NOW})`;
  await run(
    'core',
    sql`INSERT INTO core.agents (id, org_id, name) VALUES ('agt_dash_a', ${ORG}, 'Sophie'), ('agt_dash_idle', ${ORG}, 'Max')`,
    sql`INSERT INTO core.contacts (id, org_id, created_at) VALUES
      ('con_dash_a', ${ORG}, '2026-11-01T12:00:00Z'), ('con_dash_b', ${ORG}, '2026-12-04T12:00:00Z')`,
    upload('upl_1'),
    upload('upl_2'),
  );
  const [check] = await asPlatform(
    database,
    'knowledge',
    async (db) =>
      (
        await sql<{ def: string }>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'knowledge.facts'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%'`.execute(
          db,
        )
      ).rows,
  );
  closuresStored = check?.def.includes("'closure'") ?? true;
  await run(
    'knowledge',
    fact('fct_dash_hours', 'hours', { weekly: weekdays }),
    ...(closuresStored
      ? [fact('fct_dash_closed', 'closure', { startDate: '2026-12-07', endDate: '2026-12-07', note: null })]
      : []),
    fact('fct_dash_faq', 'faq', { question: 'Parking?', answer: 'Yes.' }),
    sql`INSERT INTO knowledge.docs (id, org_id, upload_id, title, type, status) VALUES
      ('doc_dash_1', ${ORG}, 'upl_1', 'Prices', 'pdf', 'failed'), ('doc_dash_2', ${ORG}, 'upl_2', 'Care', 'pdf', 'ready')`,
  );
  // Services were facts before the split; a service deleted since shows no name.
  await run(
    'appointments',
    sql`INSERT INTO appointments.services (id, org_id, name, duration_minutes, deleted_at) VALUES
      ('fct_dash_clean', ${ORG}, 'Cleaning', 60, NULL), ('fct_dash_gone', ${ORG}, 'Gone', 60, '2026-12-01T00:00:00Z')`,
  );
  await run(
    'calls',
    sql`INSERT INTO calls.tasks (id, org_id, contact_id, phone, purpose, goal, not_before, status, outcome, last_attempt_at, next_attempt_at)
      VALUES ('tsk_dash_1', ${ORG}, 'con_dash_a', '+15145550122', 'callback', 'Call', ${NOW}, 'done', 'completed', '2026-12-05T15:00:00Z', NULL),
        ('tsk_dash_2', ${ORG}, 'con_dash_a', '+15145550122', 'callback', 'Call', ${NOW}, 'done', 'busy', '2026-12-05T15:00:00Z', NULL),
        ('tsk_dash_3', ${ORG}, 'con_dash_a', '+15145550122', 'callback', 'Call', ${NOW}, 'done', 'completed', '2026-11-05T15:00:00Z', NULL),
        ('tsk_dash_4', ${ORG}, 'con_dash_a', '+15145550122', 'callback', 'Call', ${NOW}, 'scheduled', NULL, NULL, ${NOW})`,
    // In the period: the first minute of Thursday in Toronto, a closed Monday, and Tuesday in hours.
    call('2026-12-03T05:00:30Z', { from: null, outcome: 'transferred' }),
    call('2026-12-07T15:00:00Z'),
    call('2026-12-08T15:00:00Z', { outcome: 'silence' }),
    call('2026-12-08T23:30:00Z', { from: '+15145550199', outcome: null }),
    call('2026-12-09T14:00:00Z', { from: '+15145550177', outcome: 'engine_failed' }),
    // Not counted: before midnight in Toronto, never answered, and one the agent made.
    call('2026-12-03T04:59:00Z'),
    call('2026-12-08T15:00:00Z', { answered: false, outcome: 'no_minutes' }),
    call('2026-12-08T15:00:00Z', { direction: 'outbound' }),
    // The same days earlier end at 10:00 on 2 December, as today does.
    call('2026-12-02T14:59:00Z'),
    call('2026-12-02T15:01:00Z'),
    call('2026-11-26T04:59:00Z'),
    // A callback that could not be placed was still asked for.
    message('2026-12-08T15:00:00Z', { urgent: true, callback: 'not_arranged' }),
    message('2026-12-08T15:00:00Z', { handled: true }),
    // A voicemail is one message: the row is the message.
    voicemail('2026-12-08T15:00:00Z'),
    message('2026-11-28T15:00:00Z'),
  );
  await run(
    'chat',
    sql`INSERT INTO chat.widgets (id, org_id, public_key, agent_id, name, websites, color, texts, answer_level)
      VALUES ('wgt_dash_a', ${ORG}, 'pk_dash_a', NULL, 'Website', '{https://a.example,https://b.example}', '#224466', '[]', 'ai')`,
    chat('cht_dash_1', '2026-12-08T20:00:00Z', { page: 'https://a.example/book?utm=1#top', name: 'Jane' }),
    line('cht_dash_1', 1, 'agent', 'Hello'),
    line('cht_dash_1', 2, 'visitor', 'Can I pay in instalments?'),
    line('cht_dash_1', 3, 'agent', 'I am not sure.', 'none', false),
    line('cht_dash_1', 4, 'staff', 'Yes, you can.'),
    chat('cht_dash_2', '2026-12-08T21:00:00Z', { page: 'https://a.example/book', waiting: true, language: 'fr' }),
    line('cht_dash_2', 1, 'visitor', 'Bonjour'),
    line('cht_dash_2', 2, 'agent', 'Bonjour!', 'instant', true),
    line('cht_dash_2', 3, 'agent', 'Autre chose ?', 'ai'),
    chat('cht_dash_silent', '2026-12-08T22:00:00Z'),
    line('cht_dash_silent', 1, 'agent', 'Hello'),
    chat('cht_dash_old', '2026-12-01T15:00:00Z'),
    line('cht_dash_old', 1, 'visitor', 'Hi'),
    handoff('2026-12-08T20:00:00Z', 'cht_dash_1'),
  );
  await run(
    'appointments',
    appointment('2026-12-08T15:00:00Z', '2026-12-10T15:00:00Z', 'requested', 'fct_dash_clean'),
    appointment('2026-12-08T15:00:00Z', '2026-12-09T14:00:00Z', 'requested', 'fct_dash_clean'),
    appointment('2026-12-04T15:00:00Z', '2026-12-10T15:00:00Z', 'confirmed', 'fct_dash_gone'),
    appointment('2026-11-27T15:00:00Z', '2026-12-10T15:00:00Z', 'booked', 'fct_dash_clean'),
  );
  await run(
    'core',
    sql`INSERT INTO core.phone_numbers (id, org_id, e164, carrier, carrier_number_id, credential_id)
      VALUES ('num_dash_a', ${ORG}, '+15145550111', 'twilio', 'PN_dash_a', 'deployment')`,
  );
  await run(
    'sms',
    sql`INSERT INTO sms.threads (id, org_id, phone_number_id, other_e164) VALUES ('smt_dash_1', ${ORG}, 'num_dash_a', '+15145550122')`,
    text('2026-12-03T05:00:00Z', 'received'),
    text('2026-12-08T15:00:00Z', 'received'),
    text('2026-12-08T15:01:00Z', 'delivered', 'reply'),
    text('2026-12-08T15:02:00Z', 'failed', 'reply'),
    text('2026-12-08T15:03:00Z', 'delivered', 'verification'),
    // The span before, and between the two spans.
    text('2026-12-02T14:59:00Z', 'received'),
    text('2026-12-02T15:01:00Z', 'received'),
  );
  await run(
    'email',
    sql`INSERT INTO email.mailboxes (id, org_id, address, route_token) VALUES ('mbx_dash_1', ${ORG}, 'hello@acme.example', 'route_dash_1_0123456789')`,
    sql`INSERT INTO email.threads (id, org_id, mailbox_id, counterpart) VALUES ('emt_dash_1', ${ORG}, 'mbx_dash_1', 'ana@example.com')`,
    email('2026-12-08T15:00:00Z', 'received'),
    email('2026-12-08T15:01:00Z', 'spam'),
    email('2026-12-08T15:02:00Z', 'sent'),
    email('2026-12-08T15:03:00Z', 'delivered'),
    email('2026-12-08T15:04:00Z', 'bounced'),
    email('2026-12-01T15:00:00Z', 'received'),
    email('2026-12-01T15:01:00Z', 'received'),
  );
  await run(
    'inbox',
    ...conversation('icv_dash_text', 'open', 'email outgoing', 'sms incoming'),
    ...conversation('icv_dash_mail', 'open', 'sms incoming', 'email incoming'),
    ...conversation('icv_dash_voicemail', 'open', 'sms incoming', 'sms outgoing', 'voicemail incoming!'),
    ...conversation('icv_dash_answered', 'open', 'sms incoming', 'sms outgoing'),
    ...conversation('icv_dash_snoozed', 'snoozed', 'sms incoming'),
    ...conversation('icv_dash_done', 'done', 'email incoming'),
  );
  api = testApi(database, clock, CALLERS, {});
});

const read = async (token = 'owner', query = '') => {
  const answer = await api.call('GET', `/v1/dashboard${query}`, token);
  expect([answer.status, answer.body]).toEqual([200, answer.body]);
  return answer.body;
};

describe('/v1/dashboard', () => {
  it("cuts the period at the organization's midnight, and the one before at the same time of day", async () => {
    expect((await read()).period).toEqual({
      days: 7,
      time_zone: 'America/Toronto',
      first_day: '2026-12-03',
      last_day: '2026-12-09',
      from: '2026-12-03T05:00:00.000Z',
      to: '2026-12-09T15:00:00.000Z',
      previous_from: '2026-11-26T05:00:00.000Z',
      previous_to: '2026-12-02T15:00:00.000Z',
    });
    // Thirty days back crosses no clock change here, but ninety does: midnight stays midnight.
    expect((await read('owner', '?days=90')).period.from).toBe('2026-09-11T04:00:00.000Z');
  });

  it('counts the calls that were answered, how they ended and who called', async () => {
    const { calls, placed_calls } = await read();
    expect(calls).toEqual({
      answered: 5,
      previous_answered: 1,
      seconds: 300,
      // Midnight, the closed Monday and the evening; Tuesday and Wednesday morning were in hours.
      outside_hours: closuresStored ? 3 : 2,
      voicemails: 1,
      endings: { finished: 1, transferred: 1, silence: 1, call_limit: 0, in_progress: 1, other: 1 },
      callers: { once: 2, repeat: 2, hidden: 1 },
    });
    expect(placed_calls).toEqual({ reached: 1, voicemail: 0, no_answer: 0, not_connected: 1, scheduled: 1 });
  });

  it('counts chats in which the visitor wrote, and what became of them', async () => {
    const { chats } = await read();
    expect(chats).toEqual({
      total: 2,
      previous_total: 1,
      waiting_now: 1,
      staff_joined: 1,
      left_contact: 1,
      helpful: 1,
      unhelpful: 1,
      replies: { instant: 1, ai: 1, staff: 1, none: 1 },
      pages: [{ url: 'https://a.example/book', chats: 2 }],
      pages_other: 0,
      channels: [{ channel: 'web', chats: 2 }],
      languages: [
        { language: 'en', chats: 1 },
        { language: 'fr', chats: 1 },
      ],
      unanswered: 1,
      latest_unanswered: [
        {
          id: 'cht_dash_1',
          channel: 'web',
          started_at: '2026-12-08T20:00:00.000Z',
          first_message: 'Can I pay in instalments?',
        },
      ],
    });
  });

  it('gives every day and every weekday, and their sums are the totals', async () => {
    const { days, busiest, calls, chats } = await read();
    expect(days).toHaveLength(7);
    expect(days[0]).toEqual({ date: '2026-12-03', calls: 1, chats: 0 });
    expect(days[5]).toEqual({ date: '2026-12-08', calls: 2, chats: 2 });
    expect(busiest[1]).toEqual({ weekday: 'tue', morning: 1, afternoon: 2, evening: 1, night: 0 });
    expect(busiest[3]).toEqual({ weekday: 'thu', morning: 0, afternoon: 0, evening: 0, night: 1 });
    const sum = (rows: Record<string, unknown>[]) =>
      rows
        .flatMap((row) => Object.values(row))
        .reduce<number>((all, one) => all + (typeof one === 'number' ? one : 0), 0);
    expect(sum(days)).toBe(calls.answered + chats.total);
    expect(sum(busiest)).toBe(calls.answered + chats.total);
  });

  it('counts texts and emails, without spam, codes and what never arrived', async () => {
    const { texts, emails } = await read();
    expect(texts).toEqual({ received: 2, previous_received: 1, sent: 1 });
    expect(emails).toEqual({ received: 1, previous_received: 2, sent: 2 });
  });

  it('counts the open conversations that wait for the team, and which wait on a text or an email', async () => {
    expect((await read()).inbox).toEqual({ needs_action_now: { total: 3, texts: 1, emails: 1 } });
    // Whatever the period.
    expect((await read('owner', '?days=1')).inbox.needs_action_now.total).toBe(3);
  });

  it('counts appointments, messages and contacts of the period, and what waits now', async () => {
    const { appointments, messages, contacts } = await read();
    expect(appointments).toEqual({
      total: 3,
      previous_total: 1,
      statuses: { confirmed: 1, booked: 0, requested: 2, cancelled: 0 },
      services: [
        { service_id: 'fct_dash_clean', name: 'Cleaning', appointments: 2 },
        { service_id: 'fct_dash_gone', name: null, appointments: 1 },
      ],
      services_other: 0,
      to_approve_now: 1,
    });
    expect(messages).toEqual({
      total: 4,
      previous_total: 1,
      by_phone: 3,
      by_chat: 1,
      handled: 1,
      urgent: 1,
      callbacks: 1,
      new_now: { total: 4, urgent: 1, callbacks: 1 },
    });
    expect(contacts).toEqual({ total: 2, added: 1 });
  });

  it('gives each agent its work, one with none, and chats no agent instructs', async () => {
    expect((await read()).agents).toEqual([
      { agent_id: 'agt_dash_a', name: 'Sophie', calls: 5, chats: 0, seconds: 300, messages: 2, handed_over: 1 },
      { agent_id: null, name: null, calls: 0, chats: 2, seconds: 0, messages: 1, handed_over: 1 },
      { agent_id: 'agt_dash_idle', name: 'Max', calls: 0, chats: 0, seconds: 0, messages: 0, handed_over: 0 },
    ]);
  });

  it('says what is set up and which documents failed', async () => {
    const { setup, documents } = await read();
    expect(setup).toEqual({
      numbers: 1,
      numbers_without_agent: 1,
      chat_widgets: 1,
      chat_widgets_on: 1,
      chat_websites: 2,
      chat_channels: [],
      faqs: 1,
      services: 1,
    });
    expect(documents).toEqual({ ready: 1, failed: 1, latest_failed: [{ id: 'doc_dash_1', title: 'Prices' }] });
  });

  it('leaves out what the token may not list, and refuses one that may list none of it', async () => {
    const shown = (body: Record<string, unknown>) => Object.keys(body).filter((key) => body[key] !== null);
    expect(shown(await read('reader'))).toEqual([
      'period',
      'calls',
      'placed_calls',
      'chats',
      'days',
      'busiest',
      'texts',
      'emails',
      'inbox',
      'appointments',
      'messages',
    ]);
    expect(shown(await read('editor'))).toEqual(['period', 'documents']);
    expect((await api.call('GET', '/v1/dashboard', 'billing')).status).toBe(403);
    expect((await api.call('GET', '/v1/dashboard?days=0', 'owner')).status).toBe(422);
  });

  it('shows an organization none of another, and no opening hours as unknown', async () => {
    const { calls, chats, agents, contacts, documents, messages, appointments, setup, texts, emails, inbox } =
      await read('other');
    expect(calls).toMatchObject({ answered: 0, outside_hours: null, voicemails: 0 });
    expect(chats).toMatchObject({ total: 0, waiting_now: 0, pages: [], latest_unanswered: [] });
    expect([agents, contacts, documents.failed, messages.new_now.total]).toEqual([[], { total: 0, added: 0 }, 0, 0]);
    expect([texts.received, emails.received, inbox.needs_action_now.total]).toEqual([0, 0, 0]);
    expect([appointments.to_approve_now, setup.chat_widgets, setup.faqs]).toEqual([0, 0, 0]);
  });
});
