// The text chat in messaging apps (design 21.7 step 4; contracts Q277): connecting an account, what
// somebody writes there, the answers, the team, and what happens when the app or a key fails.

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { appChatJob, runAppChat } from '../src/app-chats.ts';
import { sendStaffEmail, staffEmailJob, wantedInApp } from '../src/team.ts';
import { WORDS } from '../src/texts.ts';
import { clearChats, type Harness, harness, ORG_A, ORG_B, outbox, rows } from './helpers.ts';

const database = useTestDatabase();
const KEY = 'key_maple';
const ANA = 'person_ana';
let h: Harness;
let account: string;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
  account = h.app.addAccount(KEY, 'maple').id;
  h.people.setPeople(ORG_A, 'call_readers', [{ userId: 'usr_1', email: 'staff@example.test', name: 'Staff' }]);
});

async function connect(fields: Record<string, unknown> = {}, orgId = ORG_A) {
  const widget = await h.widget(orgId, fields);
  const made = await h.as(orgId, 'POST', '/v1/chat/channels', { kind: 'telegram', widget_id: widget.id, key: KEY });
  if (made.status !== 201) throw new Error(JSON.stringify(made.body));
  return { widget, channel: made.body };
}

type Written = Partial<Parameters<Harness['app']['message']>[1]>;
const written = (fields: Written) => h.app.message(account, { conversation: ANA, name: 'Ana Roy', ...fields });
async function post(request: { url: string; headers: Record<string, string>; body: string }): Promise<number> {
  return (await h.send(new URL(request.url).pathname, request.headers, request.body)).status;
}
/** Runs the conversations that have a job, as the runner does, and gives what the app was sent since. */
async function work(attempt = 1): Promise<string[]> {
  const before = h.app.sent.length;
  const waiting = h.jobs.splice(0).filter((job) => {
    if (job.name === 'chat.app') return true;
    kept.push(job);
    return false;
  });
  const ids = new Map(waiting.map((job) => [JSON.stringify(job.data), appChatJob.data.parse(job.data)]));
  for (const data of ids.values()) outcomes.push(await runAppChat(h.services, data, attempt));
  return h.app.sent.slice(before).map((one) => one.text);
}
const kept: Harness['jobs'] = [];
const outcomes: string[] = [];
beforeEach(() => {
  kept.length = 0;
  outcomes.length = 0;
});
async function say(text: string, fields: Written = {}): Promise<string[]> {
  expect(await post(written({ text, ...fields }))).toBe(200);
  return work();
}
async function conversations() {
  return (await h.as(ORG_A, 'GET', '/v1/chat/conversations')).body.items;
}
async function open() {
  const [first] = await conversations();
  return (await h.as(ORG_A, 'GET', `/v1/chat/conversations/${first.id}`)).body;
}

describe('connecting an account', () => {
  it('checks the key, points the app here, and never shows or stores the key in clear', async () => {
    const { widget, channel } = await connect();
    expect(channel).toMatchObject({
      kind: 'telegram',
      widget_id: widget.id,
      name: '@maple',
      url: 'https://chat.example.test/maple',
      key_last4: 'aple',
      failed_at: null,
    });
    expect(JSON.stringify(channel)).not.toContain(KEY);
    expect(h.app.webhookOf(account)?.url).toMatch(/^https:\/\/voice\.example\.test\/hooks\/chat\/[\w-]{32}$/);
    const [row] = await rows(database, 'chat.channels');
    expect(Buffer.from((row as unknown as { secrets_ciphertext: Buffer }).secrets_ciphertext).includes(KEY)).toBe(
      false,
    );
    expect((await h.as(ORG_A, 'GET', '/v1/chat/channels')).body.items).toEqual([channel]);
    expect((await h.as(ORG_A, 'GET', `/v1/chat/channels/${channel.id}`)).body).toEqual(channel);
    expect((await h.as(ORG_B, 'GET', '/v1/chat/channels')).body.items).toEqual([]);
    expect((await h.as(ORG_B, 'DELETE', `/v1/chat/channels/${channel.id}`)).status).toBe(404);
  });

  it('refuses a key the app refuses, an unknown widget, and an account in use, and leaves nothing behind', async () => {
    const widget = await h.widget();
    const create = (fields: Record<string, unknown>, orgId = ORG_A) =>
      h.as(orgId, 'POST', '/v1/chat/channels', { kind: 'telegram', widget_id: widget.id, key: KEY, ...fields });
    const refused = await create({ key: 'wrong' });
    expect(refused).toMatchObject({ status: 422, body: { errors: [{ pointer: '/json/key' }] } });
    expect((await create({ widget_id: 'chw_none' })).status).toBe(404);
    h.app.failNext('unavailable');
    expect((await create({})).status).toBe(503);
    expect(await rows(database, 'chat.channels')).toEqual([]);
    expect((await create({})).status).toBe(201);
    expect((await create({})).status).toBe(409);
    const other = await h.widget(ORG_B);
    expect((await create({ widget_id: other.id }, ORG_B)).status).toBe(409);
  });

  it('takes the connection back when the app will not send its messages here', async () => {
    const widget = await h.widget();
    const { listen } = h.app;
    h.app.listen = async (...args) => {
      h.app.failNext('timeout');
      return listen.apply(h.app, args);
    };
    const made = await h.as(ORG_A, 'POST', '/v1/chat/channels', { kind: 'telegram', widget_id: widget.id, key: KEY });
    expect(made.status).toBe(503);
    expect(await rows(database, 'chat.channels')).toEqual([]);
  });

  it('says so when the server has no public address', async () => {
    h = harness(database, { publicOrigin: undefined });
    const widget = await h.widget();
    const made = await h.as(ORG_A, 'POST', '/v1/chat/channels', { kind: 'telegram', widget_id: widget.id, key: KEY });
    expect(made).toMatchObject({ status: 503 });
    expect(made.body.detail).toContain('VOICE_PUBLIC_ORIGIN');
  });

  it('takes a new key of the same account, and only of it', async () => {
    const { channel } = await connect();
    const before = h.app.webhookOf(account);
    h.app.addAccount('key_new1', account);
    h.app.addAccount('key_else', 'other');
    const patch = (body: unknown, headers = {}) =>
      h.as(ORG_A, 'PATCH', `/v1/chat/channels/${channel.id}`, body, headers);
    expect(await patch({ key: 'key_else' })).toMatchObject({
      status: 422,
      body: { errors: [{ pointer: '/json/key' }] },
    });
    expect((await patch({ key: 'key_new1' }, { 'if-match': '"old"' })).status).toBe(412);
    h.app.revoke(KEY);
    expect(await patch({ key: 'key_new1' })).toMatchObject({ status: 200, body: { key_last4: 'new1' } });
    expect(h.app.webhookOf(account)).toEqual(before);
    expect(await say('Hello')).toHaveLength(2);
    expect(h.app.sent.every((one) => one.key === 'key_new1')).toBe(true);
  });

  it('moves to another widget with its conversations, and keeps a widget it answers with', async () => {
    const { widget, channel } = await connect({ answer_level: 'instant' });
    await say('Hello');
    expect((await h.as(ORG_A, 'DELETE', `/v1/chat/widgets/${widget.id}`)).status).toBe(409);
    const next = await h.widget(ORG_A, { name: 'Next' });
    await h.as(ORG_A, 'PATCH', `/v1/chat/channels/${channel.id}`, { widget_id: next.id });
    expect((await conversations())[0].widget_id).toBe(next.id);
    // Each conversation moved is emitted, so the inbox and others see the new widget (review item 28).
    const updated = await outbox(database, 'chat.conversation.updated.v1');
    expect(updated.at(-1)?.payload).toMatchObject({
      conversation_id: (await conversations())[0].id,
      widget_id: next.id,
    });
    expect((await h.as(ORG_A, 'DELETE', `/v1/chat/widgets/${widget.id}`)).status).toBe(204);
  });

  it('disconnects, also with a key that no longer works, and keeps the conversations', async () => {
    const { channel } = await connect();
    await say('Hello');
    const late = written({ text: 'Still there?' });
    h.app.revoke(KEY);
    expect((await h.as(ORG_A, 'DELETE', `/v1/chat/channels/${channel.id}`)).status).toBe(204);
    expect(await rows(database, 'chat.channels')).toEqual([]);
    expect(await post(late)).toBe(404);
    const { id, channel: kind } = await open();
    expect(kind).toBe('telegram');
    const reply = await h.as(ORG_A, 'POST', `/v1/chat/conversations/${id}/messages`, { text: 'Hi' });
    expect(reply.status).toBe(409);
  });
});

describe('what somebody writes', () => {
  it('greets who opens the chat, says that it is automated, and answers what they ask', async () => {
    await connect();
    expect(await post(written({ opened: true }))).toBe(200);
    const [greeting] = await work();
    expect(greeting).toBe(
      "Hello! I'm the automated assistant of Maple Dental. What would you like to know?\n\nTo reach our team, write “team”.",
    );
    // Nobody asked anything yet, so staff see no conversation.
    expect(await conversations()).toEqual([]);
    h.model.answer('We open at 9.');
    expect(await say('When do you open?')).toEqual(['We open at 9.']);
    expect(h.app.typed).toEqual([ANA]);
    expect((await conversations())[0]).toMatchObject({
      channel: 'telegram',
      first_message: 'When do you open?',
      visitor_name: 'Ana Roy',
      page_url: null,
    });
    expect((await open()).messages).toMatchObject([
      { sender: 'agent', answered_by: 'instant', delivery: 'sent' },
      { sender: 'visitor', delivery: null },
      { sender: 'agent', answered_by: 'ai', delivery: 'sent' },
    ]);
    const { system, turns } = h.model.requests[0]?.request ?? { system: '', turns: [] };
    expect(system).toContain('writes the one word “team”');
    expect(system).not.toContain('button');
    expect(turns).toEqual([{ role: 'visitor', text: 'When do you open?' }]);
  });

  it("uses the widget's own greeting, in the language of the person's app", async () => {
    await connect({
      texts: [
        { language: 'en', greeting: 'Welcome to Maple!' },
        { language: 'fr', greeting: 'Bienvenue chez Maple !' },
      ],
    });
    await post(written({ opened: true, language: 'fr-CA' }));
    expect(await work()).toEqual([
      'Bienvenue chez Maple !\n\nCeci est un assistant automatisé. Pour joindre notre équipe, écrivez « équipe ».',
    ]);
    expect(await say('Bonjour')).toEqual([WORDS.fr.hello]);
  });

  it('takes a message once however often the app sends it', async () => {
    await connect({ answer_level: 'instant' });
    const request = written({ text: 'Hello' });
    expect([await post(request), await post(request)]).toEqual([200, 200]);
    expect(await work()).toHaveLength(2);
    expect(await post(request)).toBe(200);
    expect(await work()).toEqual([]);
    const start = written({ opened: true });
    await post(start);
    await post(start);
    expect(await work()).toHaveLength(1);
  });

  it('makes one conversation of two first messages that arrive together, and answers them together', async () => {
    await connect();
    await Promise.all([post(written({ text: 'Do you fix crowns?' })), post(written({ text: 'And bridges?' }))]);
    h.model.answer('Both.');
    expect((await work()).at(-1)).toBe('Both.');
    expect(await rows(database, 'chat.conversations')).toHaveLength(1);
    expect(h.model.requests).toHaveLength(1);
    expect(h.model.requests[0]?.request.turns.at(-1)?.text.split('\n').sort()).toEqual([
      'And bridges?',
      'Do you fix crowns?',
    ]);
  });

  it('sends no marks for bold, and the team’s words as they are', async () => {
    await connect();
    h.model.answer('Open until **5 p.m.** today: 2 ** 3.');
    expect((await say('Are you open?')).at(-1)).toBe('Open until 5 p.m. today: 2 ** 3.');
    const { id } = await open();
    await h.as(ORG_A, 'POST', `/v1/chat/conversations/${id}/messages`, { text: 'Until **6**' });
    expect(await work()).toEqual(['Until **6**']);
  });

  it('keeps each person’s conversation apart', async () => {
    await connect();
    await say('One');
    await say('Two', { conversation: 'person_bo' });
    expect(await conversations()).toHaveLength(2);
    expect(h.model.requests[1]?.request.turns).toEqual([{ role: 'visitor', text: 'Two' }]);
  });

  it('says that it reads only text, and not too much of it, without losing a question', async () => {
    await connect();
    await post(written({ text: 'How much is a cleaning?' }));
    await post(written({ text: null }));
    await post(written({ text: 'x'.repeat(2_001) }));
    h.model.answer('$100.');
    const sent = await work();
    expect(sent).toContain(WORDS.en.onlyText);
    expect(sent).toContain(WORDS.en.tooLong(2_000));
    expect(sent.at(-1)).toBe('$100.');
    expect(h.model.requests).toHaveLength(1);
  });

  it('takes 10 messages a minute from one person', async () => {
    await connect({ answer_level: 'instant' });
    for (let at = 0; at < 12; at += 1) expect(await post(written({ text: `Message ${at}` }))).toBe(200);
    const visitor = (await rows(database, 'chat.messages')).filter((row) => row.sender === 'visitor');
    expect(visitor).toHaveLength(10);
    h.clock.advance(61_000);
    await post(written({ text: 'Later' }));
    expect((await open()).messages.at(-1).text).toBe('Later');
  });

  it('refuses a request without the secret, and an unknown address', async () => {
    await connect();
    const request = written({ text: 'Hello' });
    expect(await post({ ...request, headers: { 'x-fake-secret': 'guess' } })).toBe(401);
    expect(await post({ ...request, headers: {} })).toBe(401);
    expect(await post({ ...request, url: `${request.url}x` })).toBe(404);
    expect(await rows(database, 'chat.messages')).toEqual([]);
  });

  it('stays silent while the widget is off', async () => {
    const { widget } = await connect();
    await post(written({ text: 'Hello' }));
    await h.as(ORG_A, 'PATCH', `/v1/chat/widgets/${widget.id}`, { enabled: false });
    expect(await post(written({ text: 'Anyone?' }))).toBe(200);
    expect(await work()).toEqual([]);
    expect(outcomes).toEqual(['gone']);
    expect(await rows(database, 'chat.messages')).toHaveLength(2);
    await h.as(ORG_A, 'PATCH', `/v1/chat/widgets/${widget.id}`, { enabled: true });
    // It answers what is asked now, not what was asked while it was off.
    h.model.answer('Yes.');
    expect(await say('And now?')).toEqual(['Yes.']);
    expect(h.model.requests[0]?.request.turns.at(-1)?.text).toBe('And now?');
  });

  it('goes on in a new conversation once one is full', async () => {
    await connect({ answer_level: 'instant' });
    for (let at = 0; at < 200; at += 1) {
      if (at % 10 === 0) h.clock.advance(61_000);
      await post(written({ text: `Message ${at}` }));
    }
    expect(await rows(database, 'chat.conversations')).toHaveLength(1);
    h.clock.advance(61_000);
    await post(written({ text: 'One more' }));
    expect(await rows(database, 'chat.conversations')).toHaveLength(2);
  });
});

describe('the team in a messaging app', () => {
  it('knows the word it tells people to write', () => {
    for (const word of [
      'team',
      'Team!',
      'équipe',
      "l'équipe",
      'human please',
      'a person',
      'I want to speak to a person',
    ]) {
      expect([word, wantedInApp(word)]).toEqual([word, 'message']);
    }
    expect(wantedInApp('Do you do team events?')).toBeNull();
    expect(wantedInApp('Can I book an appointment?')).toBe('appointment');
  });

  it('is told when somebody asks for it, and answers in the app', async () => {
    await connect();
    await say('Hello');
    expect(await say('team')).toEqual([WORDS.en.teamTold]);
    expect(await open()).toMatchObject({ answering: 'staff', waiting_since: h.clock.now().toISOString() });
    const email = staffEmailJob.data.parse(kept.find((job) => job.name === 'chat.staff_email')?.data);
    expect(await sendStaffEmail(h.services, email, 'https://voice.example.test')).toBe('sent');
    expect(h.mailer.sent[0]?.text).toContain('in a messaging app');
    // The assistant keeps out of it from here.
    expect(await say('It is about my bill')).toEqual([]);
    expect(h.model.requests).toHaveLength(0);
    const { id } = await open();
    const reply = await h.as(ORG_A, 'POST', `/v1/chat/conversations/${id}/messages`, { text: 'Hi Ana, it is paid.' });
    expect(reply).toMatchObject({ status: 201, body: { sender: 'staff', delivery: 'waiting' } });
    expect(await work()).toEqual(['Hi Ana, it is paid.']);
    expect((await open()).messages.at(-1).delivery).toBe('sent');
    // Handed back, it answers what comes next, and not what the team dealt with.
    await h.as(ORG_A, 'PATCH', `/v1/chat/conversations/${id}`, { answering: 'agent' });
    h.model.answer('Until 5.');
    expect(await say('Until when are you open?')).toEqual(['Until 5.']);
    expect(h.model.requests[0]?.request.turns.at(-1)?.text).toBe('Until when are you open?');
  });

  it("sends a staff reply on a Telegram chat, queued in the reply's own transaction", async () => {
    await connect();
    await say('Hello');
    const { id } = await open();
    // Queued inside the chat module by the route itself (review item 5: it was a 500).
    const reply = await h.as(ORG_A, 'POST', `/v1/chat/conversations/${id}/messages`, { text: 'Hi Ana, Sam here.' });
    expect(reply).toMatchObject({ status: 201, body: { sender: 'staff', delivery: 'waiting' } });
    expect(h.jobs.map((job) => job.name)).toEqual(['chat.app']);
    expect(await work()).toEqual(['Hi Ana, Sam here.']);
    expect((await open()).messages.at(-1)).toMatchObject({ sender: 'staff', delivery: 'sent' });
  });

  it('confirms an appointment there too', async () => {
    await connect();
    expect((await say('I want to book an appointment')).at(-1)).toBe(WORDS.en.teamForAppointment);
    expect(kept.find((job) => job.name === 'chat.staff_email')?.data).toMatchObject({ why: 'appointment' });
  });
});

describe('when something fails', () => {
  it('tries again until the app takes a message, without asking the model twice', async () => {
    await connect();
    await post(written({ text: 'When do you open?' }));
    const job = [...h.jobs];
    h.app.failNext('unavailable');
    await expect(work()).rejects.toMatchObject({ kind: 'unavailable' });
    h.jobs.push(...job);
    h.model.answer('At 9.');
    const { send } = h.app;
    h.app.send = async (...args) => {
      if (args[1].text === 'At 9.') h.app.failNext('timeout');
      h.app.send = send;
      return send.apply(h.app, args);
    };
    await work().catch(() => undefined);
    h.jobs.push(...job);
    await work();
    expect(h.app.sent.at(-1)?.text).toBe('At 9.');
    expect(h.model.requests).toHaveLength(1);
  });

  it('waits as long as the app asks', async () => {
    await connect({ answer_level: 'instant' });
    await post(written({ text: 'Hello' }));
    h.app.failNext('rate_limited', { retryAfterMs: 30_000 });
    expect(await work()).toEqual([]);
    expect(outcomes).toEqual(['later']);
    expect(h.jobs.at(-1)).toMatchObject({ name: 'chat.app', startAfter: new Date(h.clock.now().getTime() + 30_000) });
    expect(await work()).toHaveLength(2);
  });

  it('notes a key that stopped working, until it is replaced', async () => {
    const { channel } = await connect({ answer_level: 'instant' });
    await post(written({ text: 'Hello' }));
    h.app.revoke(KEY);
    expect(await work()).toEqual([]);
    expect(outcomes).toEqual(['key_refused']);
    const shown = () => h.as(ORG_A, 'GET', `/v1/chat/channels/${channel.id}`);
    expect((await shown()).body.failed_at).toBe(h.clock.now().toISOString());
    expect((await open()).messages[0].delivery).toBe('failed');
    h.app.addAccount(KEY, account);
    expect(await say('Hello')).toEqual([WORDS.en.hello]);
    expect((await shown()).body.failed_at).toBeNull();
  });

  it('gives up on somebody who blocked the account', async () => {
    await connect({ answer_level: 'instant' });
    h.app.block(ANA);
    expect(await say('Hello')).toEqual([]);
    expect(outcomes).toEqual(['gone']);
    expect((await open()).messages.map((one: { delivery: string }) => one.delivery)).toEqual(['failed', null]);
  });

  it('gives up on a message a day old', async () => {
    await connect({ answer_level: 'instant' });
    await post(written({ opened: true }));
    h.clock.advance(25 * 3_600_000);
    expect(await work()).toEqual([]);
    expect((await rows(database, 'chat.messages'))[0]?.delivery).toBe('failed');
  });

  it('says that something went wrong when no answer can be made', async () => {
    await connect({ answer_level: 'instant' });
    await say('Hello');
    h.knowledge.getOrgHours = async () => {
      throw new Error('broken');
    };
    await post(written({ text: 'Where are you?' }));
    const job = [...h.jobs];
    await expect(work(1)).rejects.toThrow('no answer could be made');
    h.jobs.push(...job);
    expect(await work(3)).toEqual([WORDS.en.failed]);
    h.jobs.push(...job);
    expect(await work()).toEqual([]);
  });

  it('forgets an erased conversation', async () => {
    await connect();
    await post(written({ text: 'Hello' }));
    const [{ id }] = await conversations();
    await h.as(ORG_A, 'DELETE', `/v1/chat/conversations/${id}`);
    expect(await work()).toEqual([]);
    expect(outcomes).toEqual(['gone']);
  });
});
