// /v1/sms (src/routes.ts): an organization's text threads and a thread's texts, the latest first, as
// cursor pages, behind `voice.calls.read`; and the retention purge (src/retention.ts), which deletes
// texts older than the organization's transcript retention, read from the calls module.

import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { transcriptRetentionDays } from '../src/cross-module.ts';
import { SMS_EVENTS } from '../src/events.ts';
import { retentionJob } from '../src/jobs.ts';
import { purgeOrgTexts, purgeTexts } from '../src/retention.ts';
import {
  addContact,
  api,
  asCore,
  asSms,
  clearSms,
  holdNumbers,
  messages,
  NUMBER_A,
  NUMBER_B,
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
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', (trx) => trx.deleteFrom('calls.org_settings').execute()),
  );
  w = world(database);
  await holdNumbers(w);
  n += 1;
});

const other = (i: number) => `+1514555${String(200 + i).padStart(4, '0')}`;

describe('GET /v1/sms/threads', () => {
  it("lists the organization's threads, the latest first, a page at a time", async () => {
    await addContact(database, ORG_A, `con_t${n}`, [other(1)]);
    await asCore(database, ORG_A, (trx) =>
      trx.updateTable('core.contacts').set({ display_name: 'Ana Roy' }).where('id', '=', `con_t${n}`).execute(),
    );
    for (let i = 1; i <= 3; i += 1) {
      w.clock.advance(60_000);
      await w.receive({ to: NUMBER_A, from: other(i), body: `Hi ${i}` });
    }
    await w.receive({ to: NUMBER_B, from: other(9), body: 'Not theirs' });
    const get = api(w);
    const first = await get(`${ORG_A}:read`, '/v1/sms/threads?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.items.map((item: { other_number: string }) => item.other_number)).toEqual([other(3), other(2)]);
    expect(first.body.items[0]).toMatchObject({
      number: NUMBER_A,
      contact_id: null,
      person_name: null,
      opted_out_at: null,
    });
    const second = await get(`${ORG_A}:read`, `/v1/sms/threads?limit=2&cursor=${first.body.next_cursor}`);
    expect(second.body.items.map((item: { other_number: string }) => item.other_number)).toEqual([other(1)]);
    expect(second.body.items[0]).toMatchObject({ contact_id: `con_t${n}`, person_name: 'Ana Roy' });
    expect(second.body.next_cursor).toBeNull();
    const byContact = await get(`${ORG_A}:read`, `/v1/sms/threads?contact_id=con_t${n}`);
    expect(byContact.body.items).toHaveLength(1);
  });

  it('answers 401 with no token and 403 without voice.calls.read', async () => {
    const get = api(w);
    expect((await get(`${ORG_A}:none`, '/v1/sms/threads')).status).toBe(403);
    expect((await get('', '/v1/sms/threads')).status).toBe(401);
  });
});

describe('GET /v1/sms/threads/{id}/messages', () => {
  it("lists a thread's texts, the latest first, a page at a time, with codes masked", async () => {
    for (let i = 1; i <= 3; i += 1) {
      w.clock.advance(1_000);
      await w.receive({ to: NUMBER_A, from: OTHER, body: `Text ${i}` });
    }
    w.clock.advance(1_000);
    await withOrg(database.db, ORG_A, (tx) =>
      w.sms.send(tx, { to: OTHER as never, body: 'Your code is 123456.', kind: 'verification' }),
    );
    const [thread] = await threads(database);
    const get = api(w);
    const first = await get(`${ORG_A}:read`, `/v1/sms/threads/${thread?.id}/messages?limit=2`);
    expect(first.status).toBe(200);
    expect(first.body.items.map((item: { body: string }) => item.body)).toEqual(['Your code is ••••••.', 'Text 3']);
    expect(first.body.items[0]).toMatchObject({
      direction: 'outgoing',
      status: 'sent',
      purpose: 'verification',
      sent_by: { kind: 'system', id: null },
    });
    expect(first.body.items[1]).toMatchObject({
      direction: 'incoming',
      status: 'received',
      purpose: null,
      sent_by: null,
    });
    const second = await get(
      `${ORG_A}:read`,
      `/v1/sms/threads/${thread?.id}/messages?limit=2&cursor=${first.body.next_cursor}`,
    );
    expect(second.body.items.map((item: { body: string }) => item.body)).toEqual(['Text 2', 'Text 1']);
    expect(second.body.next_cursor).toBeNull();
  });

  it("answers 404 for a thread that isn't the organization's", async () => {
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Hi' });
    const [thread] = await threads(database);
    const get = api(w);
    expect((await get(`${ORG_A}:read`, `/v1/sms/threads/${thread?.id}/messages`)).status).toBe(404);
    expect((await get(`${ORG_B}:read`, `/v1/sms/threads/${thread?.id}/messages`)).status).toBe(200);
    expect((await get(`${ORG_A}:read`, '/v1/sms/threads')).body.items).toEqual([]);
  });
});

describe('the retention purge', () => {
  async function age(days: number): Promise<void> {
    await asSms(database, (trx) =>
      trx
        .updateTable('sms.messages')
        .set({ occurred_at: new Date(w.clock.now().getTime() - days * 86_400_000) })
        .execute(),
    );
  }

  it("deletes texts older than the organization's transcript retention, and tells the inbox", async () => {
    await withOrg(database.db, ORG_A, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx.insertInto('calls.org_settings').values({ org_id: ORG_A, transcript_retention_days: 30 }).execute(),
      ),
    );
    expect(await withOrg(database.db, ORG_A, (tx) => transcriptRetentionDays(tx, ORG_A))).toBe(30);
    expect(await withOrg(database.db, ORG_B, (tx) => transcriptRetentionDays(tx, ORG_B))).toBeNull();
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'Old' });
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Old too, kept a year' });
    await age(40);
    await w.receive({ to: NUMBER_A, from: OTHER, body: 'New' });
    const result = await purgeTexts(database.db, { now: w.clock.now(), logger: w.services.logger, batch: 1 });
    expect(result).toEqual({ orgs: 2, texts: 1 });
    expect((await messages(database)).map((row) => row.body).sort()).toEqual(['New', 'Old too, kept a year']);
    const deleted = await outbox(database, SMS_EVENTS.messageDeleted);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({ org_id: ORG_A });
    expect(deleted[0]?.payload).toMatchObject({ thread_id: (await threads(database))[0]?.id });
    // Threads stay, with the contact link and the STOP state.
    expect(await threads(database)).toHaveLength(2);
  });

  it('keeps texts a year by default, then deletes them', async () => {
    await w.receive({ to: NUMBER_B, from: OTHER, body: 'Old' });
    await age(364);
    expect(await purgeOrgTexts(database.db, ORG_B, { now: w.clock.now() })).toBe(0);
    await age(367);
    expect(await purgeOrgTexts(database.db, ORG_B, { now: w.clock.now() })).toBe(1);
    expect(await messages(database)).toEqual([]);
  });

  it('runs daily, one run at a time', () => {
    expect(retentionJob).toMatchObject({ name: 'sms.retention', policy: 'exclusive' });
    expect(retentionJob.schedules?.[0]?.cron).toBe('37 4 * * *');
  });
});
