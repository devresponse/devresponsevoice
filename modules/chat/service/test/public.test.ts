import { EventSchemas, RunAgentInputSchema } from '@ag-ui/core/schemas';
import type { ChatSession, ChatStreamEvent } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { humanCheckFrom } from '../src/human-check.ts';
import { ADDRESS_LIMITS, CONVERSATION_LIMIT } from '../src/limits.ts';
import { WORDS } from '../src/texts.ts';
import {
  asCore,
  clearChats,
  type Harness,
  harness,
  infoOf,
  ORG_A,
  ORG_B,
  rows,
  runInput,
  send,
  textOf,
} from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
  h.knowledge.addFaq(ORG_A, { question: 'Is there parking?', answer: 'Yes, free parking is behind the building.' });
  h.knowledge.setHours(ORG_A, {
    timeZone: 'America/Toronto',
    weekly: [{ day: 'wed', opens: '09:00', closes: '17:00' }],
    closures: [],
  });
});

const types = (events: readonly ChatStreamEvent[]) =>
  events.map((event) => event.type).filter((type, index, all) => type !== all[index - 1]);
const ANSWERED = [
  'RUN_STARTED',
  'TEXT_MESSAGE_START',
  'TEXT_MESSAGE_CONTENT',
  'CUSTOM',
  'TEXT_MESSAGE_END',
  'RUN_FINISHED',
];
const used = async () => (await rows(database, 'chat.usage')) as unknown as Array<{ ai_replies: number }>;
async function chat(fields: Record<string, unknown> = {}): Promise<ChatSession> {
  return h.start((await h.widget(ORG_A, fields)).key);
}

describe('the widget and the session', () => {
  it('shows the look and words, filled in per language', async () => {
    const widget = await h.widget(ORG_A, {
      texts: [
        { language: 'fr', title: 'Bonjour', suggestions: ['Vos heures ?'] },
        { language: 'en', greeting: 'Hello from Maple.' },
      ],
      websites: ['https://www.example.com'],
    });
    const res = await h.request('GET', `/chat/v1/widgets/${widget.key}`, {
      headers: { origin: 'https://www.example.com' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(await res.json()).toEqual({
      key: widget.key,
      color: '#1f6feb',
      texts: [
        {
          language: 'fr',
          title: 'Bonjour',
          greeting: WORDS.fr.greeting('Maple Dental'),
          suggestions: ['Vos heures ?'],
        },
        { language: 'en', title: WORDS.en.title, greeting: 'Hello from Maple.', suggestions: [] },
      ],
      human_check_site_key: null,
    });
  });

  it("answers only the widget's own websites, and requests that name none", async () => {
    const widget = await h.widget(ORG_A, { websites: ['https://www.example.com', 'https://*.shop.example.com'] });
    const status = async (origin?: string) =>
      (
        await h.request('GET', `/chat/v1/widgets/${widget.key}`, {
          headers: origin === undefined ? {} : { origin },
        })
      ).status;
    expect([
      await status(),
      await status('https://www.example.com'),
      await status('https://a.shop.example.com'),
    ]).toEqual([200, 200, 200]);
    for (const other of ['https://example.com', 'https://shop.example.com', 'http://a.shop.example.com', 'null']) {
      expect(await status(other)).toBe(403);
    }
    const refused = await h.request('GET', `/chat/v1/widgets/${widget.key}`, {
      headers: { origin: 'https://b.example' },
    });
    expect(refused.headers.get('access-control-allow-origin')).toBe('*');
    expect(((await refused.json()) as { detail: string }).detail).toContain('https://b.example');
  });

  it('is not found when unknown, off, deleted or its organization is suspended', async () => {
    const status = async (key: string) => (await h.request('GET', `/chat/v1/widgets/${key}`)).status;
    const off = await h.widget(ORG_A, { enabled: false });
    const on = await h.widget();
    const session = await h.start(on.key);
    expect([await status('wk_none'), await status(off.key), await status(on.key)]).toEqual([404, 404, 200]);
    await asCore(database, (trx) =>
      trx.updateTable('core.orgs').set({ kit_status: 'suspended' }).where('id', '=', ORG_A).execute(),
    );
    expect(await status(on.key)).toBe(404);
    expect((await send(h, session, 'Hi', 'm1')).status).toBe(401);
  });

  it('stores only the hash of the session token, and the page without its query', async () => {
    const widget = await h.widget();
    const session = await h.start(widget.key, { page_url: 'https://www.example.com/a?email=x@example.com#top' });
    expect(session.session_token).toMatch(/^cs_[A-Za-z0-9_-]{43}$/);
    const [row] = (await rows(database, 'chat.conversations')) as unknown as Array<Record<string, unknown>>;
    expect(JSON.stringify(row)).not.toContain(session.session_token);
    expect(row).toMatchObject({ page_url: 'https://www.example.com/a', language: 'en', message_count: 0 });
  });

  it('takes no message without a session, for another conversation, or after 30 days', async () => {
    const session = await chat();
    const other = await chat();
    const post = (token: string | undefined, threadId: string) =>
      h.request('POST', '/chat/v1/messages', {
        body: runInput(threadId, 'Hi', 'm1'),
        ...(token === undefined ? {} : { token }),
      });
    expect((await post(undefined, session.conversation_id)).status).toBe(401);
    expect((await post(`cs_${'a'.repeat(43)}`, session.conversation_id)).status).toBe(401);
    expect((await post(session.session_token, other.conversation_id)).status).toBe(422);
    h.clock.advance(31 * 86_400_000);
    expect((await post(session.session_token, session.conversation_id)).status).toBe(401);
  });

  it('starts no conversation without the human check, when it is on', async () => {
    const asked: string[] = [];
    let answer = () => Response.json({ success: true });
    const fetcher = (async (_url: string, init: RequestInit) => {
      asked.push(String(init.body));
      return answer();
    }) as unknown as typeof fetch;
    const values = {
      CHAT_HUMAN_CHECK_URL: 'https://check.example/siteverify',
      CHAT_HUMAN_CHECK_SITE_KEY: 'site',
      CHAT_HUMAN_CHECK_SCRIPT_URL: 'https://check.example/api.js',
      CHAT_HUMAN_CHECK_OBJECT: 'check',
      CHAT_HUMAN_CHECK_SECRET: 'made-up',
    };
    h = harness(database, { humanCheck: humanCheckFrom(values, fetcher) });
    const { key } = await h.widget();
    const start = async (token?: string) =>
      (
        await h.request('POST', '/chat/v1/sessions', {
          body: { widget_key: key, ...(token === undefined ? {} : { human_check_token: token }) },
        })
      ).status;
    expect(await start()).toBe(422);
    expect(await start('t1')).toBe(201);
    expect(asked).toEqual(['secret=made-up&response=t1']);
    answer = () => Response.json({ success: false });
    expect(await start('t2')).toBe(403);
    answer = () => new Response('down', { status: 502 });
    expect(await start('t3')).toBe(503);
    expect(() => humanCheckFrom({ ...values, CHAT_HUMAN_CHECK_SECRET: undefined })).toThrow('set all five');
  });
});

describe('answers', () => {
  it('answers instantly with no model on an instant widget', async () => {
    const session = await chat({ answer_level: 'instant' });
    const events = await h.say(session, 'Is there parking?');
    expect(types(events)).toEqual(ANSWERED);
    expect(textOf(events)).toBe('Yes, free parking is behind the building.');
    expect(infoOf(events)).toEqual({
      answeredBy: 'instant',
      sources: [{ kind: 'faq', title: 'Is there parking?' }],
      offer: null,
    });
    expect(h.model.requests).toHaveLength(0);
    expect(await used()).toEqual([]);
  });

  it('answers as the first agent when the tier has no room for the widget’s own', async () => {
    const [first, second] = [`agt_first_${Date.now()}`, `agt_second_${Date.now()}`];
    const at = (minutes: number) => new Date(Date.UTC(2020, 0, 1, 0, minutes));
    await asCore(database, (trx) =>
      trx
        .insertInto('core.agents')
        .values([
          { id: first, org_id: ORG_A, name: 'Ava', created_at: at(0) },
          { id: second, org_id: ORG_A, name: 'Zoe', created_at: at(1) },
        ])
        .execute(),
    );
    const session = await chat({ agent_id: second });
    const nameAfter = async (question: string) => {
      h.model.answer('Yes.');
      await h.say(session, question);
      return /You are (\w+)/.exec(h.model.requests.at(-1)?.request.system ?? '')?.[1];
    };
    expect(await nameAfter('Do you cut hair on Sundays?')).toBe('Ava');
    h.limits.seedAccount(ORG_A, { state: 'active' });
    expect(await nameAfter('And on Mondays?')).toBe('Zoe');
    await asCore(database, (trx) => trx.deleteFrom('core.agents').where('id', 'in', [first, second]).execute());
  });

  it('streams the model, counts the reply and keeps the conversation', async () => {
    const agent = await asCore(database, (trx) =>
      trx
        .insertInto('core.agents')
        .values({ id: `agt_${Date.now()}`, org_id: ORG_A, name: 'Mia', extra_instructions: 'Be cheerful.' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const session = await chat({ agent_id: agent.id });
    h.model.answer('Yes! Free parking is behind the building.');
    const events = await h.say(session, 'Is there parking?');
    expect(types(events)).toEqual(ANSWERED);
    expect(events.filter((event) => event.type === 'TEXT_MESSAGE_CONTENT').length).toBeGreaterThan(1);
    expect(infoOf(events)).toEqual({
      answeredBy: 'ai',
      sources: [{ kind: 'faq', title: 'Is there parking?' }],
      offer: null,
    });
    await h.say(session, 'And on Wednesday evening?');

    const [first, second] = h.model.requests.map(({ request }) => request);
    expect(first?.system).toContain('You are Mia');
    expect(first?.system).toContain('Be cheerful.');
    expect(second?.turns.map(({ role, text }) => `${role}: ${text}`)).toEqual([
      'visitor: Is there parking?',
      'agent: Yes! Free parking is behind the building.',
      'visitor: And on Wednesday evening?',
    ]);
    expect(await used()).toMatchObject([{ org_id: ORG_A, month: '2027-01', ai_replies: 2 }]);
    const stored = (await rows(database, 'chat.messages')).filter((row) => row.seq === 2);
    expect(stored).toMatchObject([
      { sender: 'agent', answered_by: 'ai', model: 'fake-chat-1', paid_by: 'deployment', input_tokens: 100 },
    ]);
    const seen = await h.messages(session);
    expect(seen.map((message) => [message.seq, message.sender])).toEqual([
      [1, 'visitor'],
      [2, 'agent'],
      [3, 'visitor'],
      [4, 'agent'],
    ]);
    expect(Object.keys(seen[1] ?? {})).not.toContain('model');
    expect((await h.messages(session, 3)).map((message) => message.seq)).toEqual([4]);
  });

  it('greets without spending an AI reply', async () => {
    const events = await h.say(await chat(), 'Hello!');
    expect(textOf(events)).toBe(WORDS.en.hello);
    expect(await used()).toEqual([]);
  });

  it('answers instantly and gives the reply back when the model fails before its first word', async () => {
    const session = await chat();
    h.model.failNext('unavailable');
    expect(infoOf(await h.say(session, 'Is there parking?'))?.answeredBy).toBe('instant');
    h.model.answer({ text: '', finish: 'refused' });
    expect(infoOf(await h.say(session, 'Is there parking?'))?.answeredBy).toBe('instant');
    expect(await used()).toMatchObject([{ ai_replies: 0 }]);
    expect(await rows(database, 'chat.platform_usage')).toMatchObject([{ ai_replies: 0 }]);
  });

  it('keeps what was shown and ends in an error when the model breaks off', async () => {
    const session = await chat();
    h.model.answer({ text: 'Yes, free parking', breaksWith: 'unavailable' });
    const events = await h.say(session, 'Is there parking?');
    expect(events.at(-1)).toEqual({ type: 'RUN_ERROR', message: WORDS.en.failed, code: 'answer_interrupted' });
    expect((await h.messages(session)).map((message) => message.text)).toEqual([
      'Is there parking?',
      'Yes, free parking',
    ]);
    expect(await used()).toMatchObject([{ ai_replies: 1 }]);
    expect(types(await h.say(session, 'Is there parking?'))).toEqual(ANSWERED);
  });

  it('stops the model and frees the conversation when the visitor leaves', async () => {
    const session = await chat();
    h.model.answer('word '.repeat(200));
    const res = await send(h, session, 'Tell me about parking', 'm1');
    const reader = res.body?.getReader();
    for (let read = 0; read < 4; read += 1) await reader?.read();
    await reader?.cancel();
    expect(h.model.abandoned).toBe(1);
    const [, partial] = await h.messages(session);
    expect(partial?.text.length).toBeGreaterThan(0);
    expect(partial?.text.length).toBeLessThan(1_000);
    expect(types(await h.say(session, 'Is there parking?'))).toEqual(ANSWERED);
  });

  it('answers from the rest when the search fails, and in the language chosen', async () => {
    const widget = await h.widget(ORG_A, { answer_level: 'instant', texts: [{ language: 'en' }, { language: 'fr' }] });
    const session = await h.start(widget.key, { language: 'fr' });
    h.knowledge.failNextSearch(ORG_A);
    expect(textOf(await h.say(session, 'Êtes-vous ouvert aujourd’hui ?'))).toContain(WORDS.fr.openNow);
    h.knowledge.failNextSearch(ORG_A);
    const nothing = await h.say(session, 'Avez-vous un stationnement ?');
    expect(infoOf(nothing)).toEqual({ answeredBy: 'none', sources: [], offer: 'message' });
    expect(textOf(nothing)).toBe(WORDS.fr.nothing);
  });

  it('speaks AG-UI: its own schemas take the request and every event', async () => {
    const session = await chat();
    RunAgentInputSchema.parse(runInput(session.conversation_id, 'Is there parking?', 'm1'));
    h.model.answer('Yes.', { text: 'Yes', breaksWith: 'unavailable' });
    const events = [...(await h.say(session, 'Is there parking?')), ...(await h.say(session, 'Really, parking?'))];
    for (const event of events) expect(EventSchemas.safeParse(event).success).toBe(true);
    expect(new Set(events.map((event) => event.type)).size).toBe(7);
  });
});

describe('limits', () => {
  it('answers a message once, and one at a time', async () => {
    const session = await chat();
    await h.say(session, 'Is there parking?', 'same');
    expect((await send(h, session, 'Is there parking?', 'same')).status).toBe(409);
    const res = await send(h, session, 'First', 'm1');
    expect((await send(h, session, 'Second', 'm2')).status).toBe(409);
    await res.text();
    expect((await send(h, session, 'Second', 'm2')).status).toBe(200);
  });

  it('frees a conversation whose answer never ended after 90 seconds', async () => {
    const session = await chat();
    void (await send(h, session, 'First', 'm1'));
    h.clock.advance(91_000);
    const res = await send(h, session, 'Second', 'm2');
    expect(res.status).toBe(200);
    await res.text();
  });

  it('leaves the widget for others at an address where chats look for new messages', async () => {
    const { key } = await h.widget();
    const session = await h.start(key);
    for (let n = 0; n <= ADDRESS_LIMITS.reads.limit; n += 1) {
      await h.request('GET', '/chat/v1/messages', { token: session.session_token });
    }
    expect((await h.request('GET', `/chat/v1/widgets/${key}`)).status).toBe(200);
  });

  it('limits messages per conversation and per address, and says when to come back', async () => {
    const session = await chat({ answer_level: 'instant' });
    for (let n = 0; n < CONVERSATION_LIMIT.limit; n += 1) await h.say(session, 'Hello');
    const refused = await send(h, session, 'Hello', 'last');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    h.clock.advance(60_000);
    expect((await send(h, session, 'Hello', 'later')).status).toBe(200);

    const { key } = await h.widget();
    const start = (address: string) =>
      h.request('POST', '/chat/v1/sessions', { body: { widget_key: key }, headers: { 'x-real-ip': address } });
    for (let n = 0; n < ADDRESS_LIMITS.sessions.limit; n += 1) expect((await start('192.0.2.1')).status).toBe(201);
    expect((await start('192.0.2.1')).status).toBe(429);
    expect((await start('192.0.2.2')).status).toBe(201);
  });

  it('refuses an empty message, one too long, and a body too large', async () => {
    const session = await chat();
    expect((await send(h, session, '   ', 'm1')).status).toBe(422);
    expect((await send(h, session, 'x'.repeat(2_001), 'm1')).status).toBe(422);
    expect((await send(h, session, 'x'.repeat(300_000), 'm1')).status).toBe(413);
  });
});

describe('the allowance', () => {
  const credits = () => withOrg(database.db, ORG_A, (tx) => h.limits.counters(tx));
  const answeredBy = async (session: ChatSession) => infoOf(await h.say(session, 'Is there parking?'))?.answeredBy;

  it('answers instantly once the month is used up, and with AI again in the next, in the time zone of the organization', async () => {
    await h.as('org_devresponse', 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: 1 });
    const session = await chat();
    expect([await answeredBy(session), await answeredBy(session)]).toEqual(['ai', 'instant']);
    // Still January in Toronto, already February in UTC.
    h.clock.set('2027-02-01T03:00:00Z');
    expect(await answeredBy(session)).toBe('instant');
    h.clock.set('2027-02-01T06:00:00Z');
    expect(await answeredBy(session)).toBe('ai');
  });

  it('charges a credit for each AI reply, none for an instant answer, and stops at the last credit', async () => {
    h.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: 2_500 });
    const session = await chat();
    expect(infoOf(await h.say(session, 'Hello'))?.answeredBy).toBe('instant');
    expect(await credits()).toMatchObject({ remainingMilli: 2_500, instantAnswers: 1 });
    expect([await answeredBy(session), await answeredBy(session), await answeredBy(session)]).toEqual([
      'ai',
      'ai',
      'instant',
    ]);
    expect(await credits()).toMatchObject({ remainingMilli: 500, heldMilli: 0, aiChatReplies: 2 });
    // A reply the credits don't pay for isn't counted, and the model isn't asked.
    expect(await used()).toMatchObject([{ ai_replies: 2 }]);
    expect(h.model.requests).toHaveLength(2);
  });

  it('gives the credit back when the model fails before its first word or breaks off', async () => {
    const session = await chat();
    const start = (await credits()).remainingMilli;
    h.model.failNext('unavailable');
    expect(await answeredBy(session)).toBe('instant');
    expect(await credits()).toMatchObject({ remainingMilli: start, heldMilli: 0, aiChatReplies: 0 });
    h.model.answer({ text: 'Yes, behind the', breaksWith: 'unavailable' });
    expect((await h.say(session, 'Is there parking?')).at(-1)?.type).toBe('RUN_ERROR');
    // What was shown of it is recorded, and free.
    expect(await credits()).toMatchObject({ remainingMilli: start, heldMilli: 0, aiChatReplies: 1 });
  });

  it('stops at the platform day limit without spending the month of the organization', async () => {
    await h.as('org_devresponse', 'PATCH', '/v1/ops/chat/settings', { daily_ai_replies: 1 });
    const session = await chat();
    expect([await answeredBy(session), await answeredBy(session)]).toEqual(['ai', 'instant']);
    expect(await used()).toMatchObject([{ ai_replies: 1 }]);
    h.clock.advance(86_400_000);
    expect(await answeredBy(session)).toBe('ai');
  });

  it('is never passed by replies at the same moment', async () => {
    await h.as('org_devresponse', 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: 3 });
    const sessions = await Promise.all(Array.from({ length: 8 }, () => chat()));
    const answers = await Promise.all(sessions.map(answeredBy));
    expect(answers.filter((by) => by === 'ai')).toHaveLength(3);
    expect(await used()).toMatchObject([{ ai_replies: 3 }]);
  });

  it('is counted for each organization alone', async () => {
    await h.as('org_devresponse', 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: 0 });
    const b = await h.start((await h.widget(ORG_B)).key);
    expect(await answeredBy(await chat())).toBe('instant');
    expect(await answeredBy(b)).toBe('ai');
  });
});
