// The nightly purge of closed call tasks (briefs QUESTIONS.md Q43; design 12 "Retention"): a closed
// task past its organization's transcript retention goes and one inside it stays, each organization's
// retention applies only to its own tasks, open tasks stay whatever their age, and a second run
// deletes nothing more. A task closes when the database stamps its `updated_at` (QUESTIONS.md Q7), so
// the tests read that stamp and run the purge at times counted from it.

import type { CallTaskId, E164, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { createLogger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { purgeJob } from '../src/jobs.ts';
import { purgeClosedTasks } from '../src/purge.ts';
import type { TaskTables } from '../src/tables.ts';
import { CALLBACK_DELAY_SECONDS, clearTasks, type Harness, harness, seedOrgs } from './helpers.ts';

const database = useTestDatabase();

const ORG_A = 'org_tasks_purge_a';
const ORG_B = 'org_tasks_purge_b';
// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const JANE: E164 = '+15145550161';
const JOHN: E164 = '+15145550162';
const SAM: E164 = '+15145550163';
const DAY_MS = 86_400_000;

let h: Harness;

function run<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrg(database.db, orgId, work);
}

beforeEach(async () => {
  await seedOrgs(database, ORG_A, ORG_B);
  await clearTasks(database);
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ transcript_retention_days: null }).execute(),
  );
  h = harness();
});

async function setRetention(orgId: OrgId, days: number | null): Promise<void> {
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ transcript_retention_days: days }).where('id', '=', orgId).execute(),
  );
}

/** A callback asked for on a call: held while auto-callback is off, else scheduled. */
async function callback(orgId: OrgId, phone: E164): Promise<CallTaskId> {
  const message = h.subjects.addMessage(orgId, { callbackNumber: phone, callback: 'not_requested' });
  const made = await run(orgId, (tx) =>
    h.service.createCallback(tx, { messageId: message, phone, name: 'Jane Doe', goal: 'Call back about the order.' }),
  );
  return made.task.id;
}

/** One organization's tasks: a cancelled one, one done after a call, one held and one scheduled. */
async function seed(orgId: OrgId): Promise<Record<'cancelled' | 'done' | 'held' | 'scheduled', CallTaskId>> {
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ auto_callback: false }).where('id', '=', orgId).execute(),
  );
  const cancelled = await callback(orgId, JANE);
  await run(orgId, (tx) => h.service.cancel(tx, cancelled));
  const held = await callback(orgId, JOHN);
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ auto_callback: true }).where('id', '=', orgId).execute(),
  );
  const done = await callback(orgId, SAM);
  const scheduled = await callback(orgId, SAM);
  h.clock.advance(CALLBACK_DELAY_SECONDS * 1000);
  await run(orgId, (tx) => h.service.startAttempt(tx, done));
  await run(orgId, (tx) =>
    h.service.finishAttempt(tx, {
      taskId: done,
      result: { kind: 'called', callId: `call_${orgId}`, observed: 'completed' },
    }),
  );
  return { cancelled, done, held, scheduled };
}

/** The organization's task IDs still stored, sorted. */
async function remaining(orgId: OrgId): Promise<CallTaskId[]> {
  const rows = await withPlatform(database.db, (tx) =>
    platformDb<TaskTables & VoiceDatabase>(tx)
      .selectFrom('call_tasks')
      .select('id')
      .where('org_id', '=', orgId)
      .orderBy('id')
      .execute(),
  );
  return rows.map((row) => row.id);
}

/** When the last of the closed tasks closed: the latest `updated_at` among them. */
async function lastClosedAt(): Promise<number> {
  const row = await withPlatform(database.db, (tx) =>
    platformDb<TaskTables & VoiceDatabase>(tx)
      .selectFrom('call_tasks')
      .select((eb) => eb.fn.max('updated_at').as('at'))
      .where('status', 'in', ['done', 'cancelled'])
      .executeTakeFirstOrThrow(),
  );
  return new Date(row.at as Date).getTime();
}

function purgeAt(ms: number) {
  return purgeClosedTasks({ db: database.db, now: () => new Date(ms), logger: createLogger({ write: () => {} }) });
}

const sorted = (ids: CallTaskId[]): CallTaskId[] => [...ids].sort();

describe('the nightly purge of closed call tasks (briefs Q43)', () => {
  it('deletes closed tasks past the retention, keeps those inside it and every open task, and deletes nothing more on a second run', async () => {
    await setRetention(ORG_A, 30);
    const a = await seed(ORG_A);
    const closedAt = await lastClosedAt();
    expect(await purgeAt(closedAt + 29 * DAY_MS)).toEqual({ tasks: 0 });
    expect(await remaining(ORG_A)).toEqual(sorted(Object.values(a)));
    expect(await purgeAt(closedAt + 30 * DAY_MS + 1000)).toEqual({ tasks: 2 });
    expect(await remaining(ORG_A)).toEqual(sorted([a.held, a.scheduled]));
    expect(await purgeAt(closedAt + 30 * DAY_MS + 2000)).toEqual({ tasks: 0 });
    // Open tasks stay whatever their age.
    expect(await purgeAt(closedAt + 3_650 * DAY_MS)).toEqual({ tasks: 0 });
    expect(await remaining(ORG_A)).toEqual(sorted([a.held, a.scheduled]));
    expect(await run(ORG_A, (tx) => h.service.get(tx, a.cancelled))).toBeNull();
  });

  it("applies each organization's retention only to its own tasks; with none set, the default of 1 year", async () => {
    await setRetention(ORG_A, 30);
    await setRetention(ORG_B, null);
    const a = await seed(ORG_A);
    const b = await seed(ORG_B);
    const closedAt = await lastClosedAt();
    expect(await purgeAt(closedAt + 31 * DAY_MS)).toEqual({ tasks: 2 });
    expect(await remaining(ORG_A)).toEqual(sorted([a.held, a.scheduled]));
    expect(await remaining(ORG_B)).toEqual(sorted(Object.values(b)));
    expect(await purgeAt(closedAt + 364 * DAY_MS)).toEqual({ tasks: 0 });
    expect(await remaining(ORG_B)).toEqual(sorted(Object.values(b)));
    expect(await purgeAt(closedAt + 367 * DAY_MS)).toEqual({ tasks: 2 });
    expect(await remaining(ORG_B)).toEqual(sorted([b.held, b.scheduled]));
  });

  it('runs nightly at 03:43 UTC, one run at a time', () => {
    expect(purgeJob.name).toBe('call_tasks.purge');
    expect(purgeJob.policy).toBe('exclusive');
    expect(purgeJob.schedules).toEqual([{ cron: '43 3 * * *', tz: 'UTC', data: {} }]);
  });
});
