import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { purgeChats } from '../src/jobs.ts';
import { asCore, clearChats, type Harness, harness, OPERATOR, ORG_A, ORG_B, rows, silentLogger } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await clearChats(database);
  h = harness(database);
});

describe('/v1/chat/widgets', () => {
  it('creates one with defaults, reads, lists, changes and deletes it', async () => {
    const made = await h.as(ORG_A, 'POST', '/v1/chat/widgets', { name: 'Website' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      name: 'Website',
      agent_id: null,
      websites: [],
      answer_level: 'ai',
      enabled: true,
      texts: [{ language: 'en', title: null, greeting: null, suggestions: [] }],
    });
    expect(made.body.key).toMatch(/^wk_[A-Za-z0-9_-]{24}$/);
    const path = `/v1/chat/widgets/${made.body.id}`;
    const got = await h.as(ORG_A, 'GET', path);
    expect(got.body).toEqual(made.body);

    expect((await h.as(ORG_A, 'PATCH', path, { color: '#ff0000' }, { 'if-match': '"old"' })).status).toBe(412);
    const changed = await h.as(
      ORG_A,
      'PATCH',
      path,
      { color: '#ff0000', texts: [{ language: 'fr' }], answer_level: 'instant' },
      { 'if-match': got.etag ?? '' },
    );
    expect(changed.body).toMatchObject({ color: '#ff0000', texts: [{ language: 'fr' }], answer_level: 'instant' });
    expect(changed.body.name).toBe('Website');

    await h.widget(ORG_A, { name: 'Second' });
    const page = await h.as(ORG_A, 'GET', '/v1/chat/widgets?limit=1');
    const rest = await h.as(ORG_A, 'GET', `/v1/chat/widgets?limit=1&cursor=${page.body.next_cursor}`);
    expect([...page.body.items, ...rest.body.items].map((one) => one.name)).toEqual(['Website', 'Second']);
    expect(rest.body.next_cursor).toBeNull();

    const etag = (await h.as(ORG_A, 'GET', path)).etag ?? '';
    expect((await h.as(ORG_A, 'DELETE', path, undefined, { 'if-match': etag })).status).toBe(204);
    expect((await h.as(ORG_A, 'GET', path)).status).toBe(404);
    expect((await h.request('GET', `/chat/v1/widgets/${made.body.key}`)).status).toBe(404);
  });

  it('refuses a website that is not one, a language twice and an agent of another organization', async () => {
    const status = async (fields: unknown) =>
      (await h.as(ORG_A, 'POST', '/v1/chat/widgets', { name: 'Website', ...(fields as object) })).status;
    for (const website of ['www.example.com', 'http://example.com', 'https://example.com/a', "https://a.com' *", '*']) {
      expect([website, await status({ websites: [website] })]).toEqual([website, 422]);
    }
    const good = ['https://example.com', 'https://*.example.com', 'https://example.com:8443', 'http://localhost:3000'];
    expect(await status({ websites: good })).toBe(201);
    expect(await status({ texts: [{ language: 'en' }, { language: 'en' }] })).toBe(422);
    const agent = { id: `agt_b${Date.now()}`, org_id: ORG_B, name: 'Theirs' };
    await asCore(database, (trx) => trx.insertInto('core.agents').values(agent).execute());
    expect(await status({ agent_id: agent.id })).toBe(422);
  });
});

describe('/v1/chat/conversations', () => {
  it('lists those with messages, the latest first, by widget and by unanswered questions', async () => {
    const one = await h.widget(ORG_A, { answer_level: 'instant' });
    const two = await h.widget(ORG_A, { answer_level: 'ai' });
    await h.start(one.key);
    const asked = [];
    for (const widget of [one, two, one]) {
      h.clock.advance(1_000);
      const session = await h.start(widget.key);
      await h.say(session, 'Do you sell gift cards?');
      asked.push(session.conversation_id);
    }
    const ids = async (query: string) =>
      (await h.as(ORG_A, 'GET', `/v1/chat/conversations${query}`)).body.items.map((item: { id: string }) => item.id);
    expect(await ids('')).toEqual([...asked].reverse());
    expect(await ids(`?widget_id=${two.id}`)).toEqual([asked[1]]);
    expect(await ids('?unanswered=true')).toEqual([asked[2], asked[0]]);
    const first = await h.as(ORG_A, 'GET', '/v1/chat/conversations?limit=2');
    expect(first.body.items[0]).toMatchObject({ first_message: 'Do you sell gift cards?', message_count: 2 });
    expect(await ids(`?limit=2&cursor=${first.body.next_cursor}`)).toEqual([asked[0]]);
  });

  it('shows one with its messages, and erases it for good', async () => {
    const session = await h.start((await h.widget()).key);
    await h.say(session, 'Do you sell gift cards?');
    const path = `/v1/chat/conversations/${session.conversation_id}`;
    const { body } = await h.as(ORG_A, 'GET', path);
    expect(body.messages).toMatchObject([
      { seq: 1, sender: 'visitor', answered_by: null, model: null },
      { seq: 2, sender: 'agent', answered_by: 'ai', model: 'fake-chat-1' },
    ]);
    expect((await h.as(ORG_A, 'DELETE', path)).status).toBe(204);
    expect((await h.as(ORG_A, 'DELETE', path)).status).toBe(404);
    expect(await rows(database, 'chat.messages')).toEqual([]);
    expect((await h.request('GET', '/chat/v1/messages', { token: session.session_token })).status).toBe(401);
  });
});

describe('the allowance', () => {
  it('counts what the credits left still pay for as the month of the organization', async () => {
    h.limits.seedAccount(ORG_A, { state: 'free', remainingMilli: 10_900 });
    const limit = async () => (await h.as(ORG_A, 'GET', '/v1/chat/usage')).body.monthly_limit;
    expect(await limit()).toBe(10);
    await h.say(await h.start((await h.widget()).key), 'Do you sell gift cards?');
    expect(await limit()).toBe(10);
    await h.as(OPERATOR, 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: 50 });
    expect(await limit()).toBe(10);
    h.limits.addCredits(ORG_A, 100_000);
    expect(await limit()).toBe(50);
  });

  it('shows the organization its month, and the operator every setting', async () => {
    const session = await h.start((await h.widget()).key);
    await h.say(session, 'Do you sell gift cards?');
    const usage = { month: '2027-01', ai_replies: 1, monthly_limit: 300 };
    expect((await h.as(ORG_A, 'GET', '/v1/chat/usage')).body).toEqual(usage);
    expect((await h.as(OPERATOR, 'GET', '/v1/ops/chat/settings')).body).toMatchObject({
      monthly_ai_replies: 300,
      daily_ai_replies: 2_000,
      ai_replies_today: 1,
    });
    const own = await h.as(OPERATOR, 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: 50 });
    expect(own.body).toEqual({ org_id: ORG_A, monthly_ai_replies: 50, usage: { ...usage, monthly_limit: 50 } });
    const back = await h.as(OPERATOR, 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: null });
    expect(back.body.usage.monthly_limit).toBe(300);
    expect((await h.as(OPERATOR, 'GET', '/v1/ops/chat/orgs/org_none')).status).toBe(404);
    expect((await h.as(ORG_A, 'GET', '/v1/ops/chat/settings')).status).toBe(403);
  });
});

describe('isolation and retention', () => {
  it("never shows one organization another's rows, nor lets it write its own allowance", async () => {
    const widget = await h.widget(ORG_A);
    const session = await h.start(widget.key);
    await h.say(session, 'Do you sell gift cards?');
    await h.as(OPERATOR, 'PUT', `/v1/ops/chat/orgs/${ORG_A}`, { monthly_ai_replies: 7 });
    for (const path of [`/v1/chat/widgets/${widget.id}`, `/v1/chat/conversations/${session.conversation_id}`]) {
      expect((await h.as(ORG_B, 'GET', path)).status).toBe(404);
    }
    const tables = ['chat.widgets', 'chat.conversations', 'chat.messages', 'chat.usage', 'chat.org_settings'] as const;
    const count = (orgId: string) =>
      withOrg(database.db, orgId, (tx) =>
        inModule(tx, 'chat', async (trx) => {
          const found: boolean[] = [];
          for (const table of tables) {
            const rows = await trx
              .selectFrom(table as 'chat.messages')
              .select('org_id')
              .execute();
            found.push(rows.length > 0);
          }
          return found;
        }),
      );
    expect(await count(ORG_B)).toEqual([false, false, false, false, false]);
    expect(await count(ORG_A)).toEqual([true, true, true, true, true]);
    for (const write of [
      () =>
        withOrg(database.db, ORG_A, (tx) =>
          inModule(tx, 'chat', (trx) => trx.updateTable('chat.usage').set({ ai_replies: 0 }).execute()),
        ),
      () =>
        withOrg(database.db, ORG_A, (tx) =>
          inModule(tx, 'chat', (trx) =>
            trx.insertInto('chat.org_settings').values({ org_id: ORG_A, monthly_ai_replies: 1 }).execute(),
          ),
        ),
      () =>
        withOrg(database.db, ORG_A, (tx) =>
          inModule(tx, 'chat', (trx) => trx.selectFrom('chat.platform_settings').selectAll().execute()),
        ),
    ]) {
      await expect(write()).rejects.toThrow('permission denied');
    }
  });

  it('deletes conversations after 90 days, empty ones after one, and deleted widgets after them', async () => {
    const widget = await h.widget();
    const old = await h.start(widget.key);
    await h.say(old, 'Do you sell gift cards?');
    const path = `/v1/chat/widgets/${widget.id}`;
    h.clock.advance(60 * 86_400_000);
    await h.start(widget.key);
    const recent = await h.start(widget.key);
    await h.say(recent, 'Do you sell gift cards?');
    await h.as(ORG_A, 'DELETE', path, undefined, { 'if-match': (await h.as(ORG_A, 'GET', path)).etag ?? '' });
    const purge = () => purgeChats(database.db, { now: h.clock.now(), logger: silentLogger, batch: 1 });
    expect(await purge()).toEqual({ conversations: 0, widgets: 0 });
    h.clock.advance(31 * 86_400_000);
    expect(await purge()).toEqual({ conversations: 2, widgets: 0 });
    expect((await rows(database, 'chat.messages')).map((row) => row.conversation_id)).toEqual([
      recent.conversation_id,
      recent.conversation_id,
    ]);
    h.clock.advance(60 * 86_400_000);
    expect(await purge()).toEqual({ conversations: 1, widgets: 1 });
  });
});
