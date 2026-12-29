// The jobs (src/jobs.ts): unsnoozing, the monthly partitions, and rebuilding the summaries.

import { inModule, inModulePlatform, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { jobs, partitionsJob, rebuildJob, unsnoozeJob } from '../src/jobs.ts';
import {
  asModule,
  clearAll,
  clock,
  conversations,
  deliver,
  inboxOutbox,
  items,
  jobContext,
  minutes,
  ORG_A,
  ORG_B,
  smsMessage,
} from './helpers.ts';

const database = useTestDatabase();

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

/** Runs one statement as the database's owner (the user in DATABASE_URL), outside the module roles. */
async function owner(text: string): Promise<Record<string, unknown>[]> {
  return database.db.transaction().execute(async (trx) => {
    await sql`set local role none`.execute(trx);
    return (await sql.raw<Record<string, unknown>>(text).execute(trx)).rows;
  });
}

let n = 0;
beforeEach(async () => {
  await clearAll(database);
  n += 1;
});

const phone = (i = 0) => `+1416999${String(n * 10 + i).padStart(4, '0')}`;

async function smsConversation(orgId: string, i: number): Promise<string> {
  await deliver(
    database,
    'sms',
    orgId,
    smsMessage({ id: `m_${n}_${i}`, thread: `t_${n}_${i}`, from: phone(i), at: clock.now() }),
  );
  return (await conversations(database, orgId)).find((c) => c.identity_key === `phone:${phone(i)}`)?.id as string;
}

describe('the jobs', () => {
  it('are the three, with their schedules', () => {
    expect(jobs.map((job) => job.name)).toEqual(['inbox.unsnooze', 'inbox.partitions', 'inbox.rebuild']);
    expect(unsnoozeJob.schedules?.[0]?.cron).toBe('* * * * *');
    expect(rebuildJob.schedules ?? []).toEqual([]);
  });
});

describe('inbox.unsnooze', () => {
  it('reopens what is due, in every organization, with an event each, and leaves the rest', async () => {
    const due = await smsConversation(ORG_A, 1);
    const later = await smsConversation(ORG_A, 2);
    const other = await smsConversation(ORG_B, 3);
    await asModule(database, 'inbox', async (trx) => {
      await trx
        .updateTable('inbox.conversations')
        .set({ status: 'snoozed', snoozed_until: minutes(-1) })
        .where('id', 'in', [due, other])
        .execute();
      await trx
        .updateTable('inbox.conversations')
        .set({ status: 'snoozed', snoozed_until: minutes(30) })
        .where('id', '=', later)
        .execute();
    });
    await unsnoozeJob.run({ ...jobContext(database), data: {} } as never);
    const a = await conversations(database, ORG_A);
    expect(a.find((c) => c.id === due)).toMatchObject({ status: 'open', snoozed_until: null });
    expect(a.find((c) => c.id === later)).toMatchObject({ status: 'snoozed' });
    expect((await conversations(database, ORG_B))[0]).toMatchObject({ status: 'open' });
    const events = await inboxOutbox(database, 'inbox.conversation.updated.v1');
    const seen = events.map((e) => [e.org_id, e.payload.conversation_id, e.payload.changed_by]);
    expect(seen).toContainEqual([ORG_A, due, null]);
    expect(seen).toContainEqual([ORG_B, other, null]);
    expect(events).toHaveLength(2);
  });
});

describe('inbox.partitions', () => {
  it('makes sure the next months have their partitions', async () => {
    await partitionsJob.run({ ...jobContext(database), data: {} } as never);
    const parts = await withPlatform(database.db, (tx) =>
      inModule(tx, 'inbox', (trx) =>
        sql<{ name: string }>`
          select c.relname as name from pg_inherits i
          join pg_class c on c.oid = i.inhrelid
          where i.inhparent = 'inbox.items'::regclass order by 1`.execute(trx),
      ),
    );
    const names = parts.rows.map((r) => r.name);
    const month = (offset: number) => {
      const d = new Date();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + offset);
      return `items_${d.getUTCFullYear()}_${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };
    for (const offset of [0, 1, 2, 3]) expect(names).toContain(month(offset));
  });

  it('creates a missing month as voice_inbox_platform, moving that month’s rows out of the default partition', async () => {
    const start = new Date();
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
    start.setUTCMonth(start.getUTCMonth() + 2);
    const name = `items_${start.getUTCFullYear()}_${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
    // As if the job had not run: the month has no partition, and an item of that month arrived.
    await owner(`drop table inbox.${name}`);
    const at = new Date(start.getTime() + 3 * 86_400_000);
    await deliver(database, 'sms', ORG_A, smsMessage({ id: `m_${n}_late`, thread: `t_${n}_late`, from: phone(7), at }));
    const inDefault = async () => (await owner('select count(*)::int as n from inbox.items_default'))[0]?.n;
    expect(await inDefault()).toBe(1);

    // The job runs as voice_inbox_platform; the plain module role may not call the function.
    await partitionsJob.run({ ...jobContext(database), data: {} } as never);
    const placed = await owner(
      `select tableoid::regclass::text as part from inbox.items where source_id = 'm_${n}_late'`,
    );
    expect(placed).toEqual([{ part: `inbox.${name}` }]);
    expect(await inDefault()).toBe(0);
    expect((await items(database, ORG_A)).map((i) => i.source_id)).toContain(`m_${n}_late`);
    await expect(
      withOrg(database.db, ORG_A, (tx) =>
        inModule(tx, 'inbox', (trx) => sql`select inbox.ensure_partitions(current_date, 0)`.execute(trx)),
      ),
    ).rejects.toThrow(/permission denied/);
    // A second run has nothing to do.
    const again = await withPlatform(database.db, (tx) =>
      inModulePlatform(tx, 'inbox', (trx) =>
        sql<{ n: number }>`select inbox.ensure_partitions(current_date, 3) as n`.execute(trx),
      ),
    );
    expect(again.rows[0]?.n).toBe(0);
  });
});

describe('inbox.rebuild', () => {
  it('recomputes one organization’s summaries and records the run', async () => {
    const a = await smsConversation(ORG_A, 1);
    const b = await smsConversation(ORG_B, 2);
    await asModule(database, 'inbox', (trx) =>
      trx
        .updateTable('inbox.conversations')
        .set({ item_count: 99, preview: 'wrong', needs_action: false })
        .where('id', 'in', [a, b])
        .execute(),
    );
    await rebuildJob.run({ ...jobContext(database, { orgId: ORG_A }), data: { orgId: ORG_A } } as never);
    expect((await conversations(database, ORG_A))[0]).toMatchObject({
      item_count: 1,
      preview: 'Hello there',
      needs_action: true,
    });
    expect((await conversations(database, ORG_B))[0]).toMatchObject({ item_count: 99, preview: 'wrong' });
    const runs = await asModule(database, 'inbox', (trx) => trx.selectFrom('inbox.rebuilds').selectAll().execute());
    expect(runs.at(-1)).toMatchObject({ org_id: ORG_A, status: 'done', modules: ['inbox'] });
    expect(runs.at(-1)?.detail).toMatchObject({ conversations: 1, removed_conversations: 0 });
  });

  it('drops conversations left with nothing', async () => {
    await asModule(database, 'inbox', (trx) =>
      trx
        .insertInto('inbox.conversations')
        .values({ id: `icv_empty_${n}`, org_id: ORG_A, identity_key: `phone:${phone(5)}` })
        .execute(),
    );
    await rebuildJob.run({ ...jobContext(database), data: { orgId: null } } as never);
    expect(await conversations(database, ORG_A)).toEqual([]);
  });
});
