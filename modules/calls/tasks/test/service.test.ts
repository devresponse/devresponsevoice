// What the contract suite doesn't cover: the Wave 1 stand-in for mayCall (briefs Q38), the
// call_task events (10.5, 10.9), cancel (10.4), the events of the step that erases a person (12;
// contracts Q273), row-level security on `calls.tasks` (12) and the factory's options (contracts Q111).

import type { E164, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { isDomainError } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { outboundDisabledMayCall, PostgresTaskService } from '../src/service.ts';
import { CALLBACK_DELAY_SECONDS, clearTasks, type Harness, harness, seedOrgs, taskDriver } from './helpers.ts';

const database = useTestDatabase();

const ORG_A = 'org_tasks_service_a';
const ORG_B = 'org_tasks_service_b';
// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const JANE: E164 = '+15145550141';
const SAM: E164 = '+15145550143';
const HOUR_MS = 3_600_000;

beforeEach(async () => {
  await seedOrgs(database, ORG_A, ORG_B);
  await clearTasks(database);
});

function run<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrg(database.db, orgId, work);
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
}

async function heldCallback(h: Harness, orgId: OrgId = ORG_A, phone: E164 = JANE) {
  const message = h.subjects.addMessage(orgId, { callbackNumber: phone, callback: 'not_requested' });
  return run(orgId, (tx) =>
    h.service.createCallback(tx, { messageId: message, phone, name: 'Jane Doe', goal: 'Call back about the order.' }),
  );
}

describe('Wave 1: outbound is off (briefs Q38)', () => {
  it('a callback asked for on a call is stored, held for the staff, never due and listed as open', async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const made = await heldCallback(h);
    expect(made.callback).toBe('staff_will_call');
    expect(made.task).toMatchObject({ purpose: 'callback', status: 'held', nextAttemptAt: null, phone: JANE });
    expect(await run(ORG_A, (tx) => h.service.get(tx, made.task.id))).toEqual(made.task);
    expect((await run(ORG_A, (tx) => h.service.listOpenForNumber(tx, JANE))).map((t) => t.id)).toEqual([made.task.id]);
    h.clock.advance(24 * HOUR_MS);
    expect(await run(ORG_A, (tx) => h.service.startAttempt(tx, made.task.id))).toMatchObject({
      started: false,
      why: 'not_scheduled',
    });
  });

  it('a task asked for through the API is not made: outbound_disabled', async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const jane = await taskDriver(database, h).seedContact(ORG_A, { phone: JANE, name: 'Jane Doe' });
    const result = await run(ORG_A, (tx) =>
      h.service.create(tx, { contactId: jane, purpose: 'follow_up', goal: 'Tell them the order is ready.' }),
    );
    expect(result).toEqual({ created: false, reason: 'outbound_disabled' });
    expect(h.events.emitted).toEqual([]);
  });
});

describe('call_task events (10.5, 10.9)', () => {
  it('call_task.updated when a task is made, held or claimed, with the task as it now stands', async () => {
    const h = harness();
    const held = await heldCallback(h);
    h.clock.advance(1000);
    const jane = await run(ORG_A, async (tx) => (await h.service.get(tx, held.task.id))?.contactId ?? '');
    const made = await run(ORG_A, (tx) => h.service.create(tx, { contactId: jane, purpose: 'follow_up', goal: 'Hi.' }));
    if (!made.created) throw new Error('expected a task');
    await run(ORG_A, (tx) => h.service.startAttempt(tx, made.task.id));
    expect(h.events.ofType('call_task.updated').map((e) => [e.org_id, e.data])).toEqual([
      [
        ORG_A,
        {
          task_id: held.task.id,
          campaign_id: null,
          status: 'scheduled',
          attempts: 0,
          next_attempt_at: new Date(Date.parse('2026-12-07T15:00:00Z') + CALLBACK_DELAY_SECONDS * 1000).toISOString(),
        },
      ],
      [
        ORG_A,
        {
          task_id: made.task.id,
          campaign_id: null,
          status: 'scheduled',
          attempts: 0,
          next_attempt_at: made.task.nextAttemptAt?.toISOString(),
        },
      ],
      [ORG_A, { task_id: made.task.id, campaign_id: null, status: 'in_progress', attempts: 0, next_attempt_at: null }],
    ]);
  });

  it('a held callback is announced as held', async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const held = await heldCallback(h);
    expect(h.events.ofType('call_task.updated').map((e) => e.data)).toEqual([
      { task_id: held.task.id, campaign_id: null, status: 'held', attempts: 0, next_attempt_at: null },
    ]);
  });

  it('a skipped attempt emits call_task.skipped then call_task.updated; a final outcome call_task.completed', async () => {
    const h = harness();
    const { task } = await heldCallback(h);
    h.clock.advance(CALLBACK_DELAY_SECONDS * 1000);
    await run(ORG_A, (tx) => h.service.startAttempt(tx, task.id));
    const next = new Date(h.clock.now().getTime() + HOUR_MS);
    h.events.clear();
    await run(ORG_A, (tx) =>
      h.service.finishAttempt(tx, {
        taskId: task.id,
        result: { kind: 'skipped', reason: 'org_closed', nextAttemptAt: next },
      }),
    );
    expect(h.events.emitted.map((e) => [e.type, e.data])).toEqual([
      [
        'call_task.skipped',
        { task_id: task.id, campaign_id: null, reason: 'org_closed', next_attempt_at: next.toISOString() },
      ],
      [
        'call_task.updated',
        { task_id: task.id, campaign_id: null, status: 'scheduled', attempts: 0, next_attempt_at: next.toISOString() },
      ],
    ]);
    h.clock.set(next);
    await run(ORG_A, (tx) => h.service.startAttempt(tx, task.id));
    h.events.clear();
    await run(ORG_A, (tx) =>
      h.service.finishAttempt(tx, {
        taskId: task.id,
        result: { kind: 'called', callId: 'call_events_1', observed: 'completed' },
      }),
    );
    expect(h.events.emitted.map((e) => [e.type, e.data])).toEqual([
      [
        'call_task.updated',
        { task_id: task.id, campaign_id: null, status: 'done', attempts: 1, next_attempt_at: null },
      ],
      [
        'call_task.completed',
        { task_id: task.id, campaign_id: null, outcome: 'completed', attempts: 1, call_id: 'call_events_1' },
      ],
    ]);
  });

  it('a task that ends as failed after its routes keep failing completes with no call', async () => {
    const h = harness();
    const { task } = await heldCallback(h);
    h.clock.advance(CALLBACK_DELAY_SECONDS * 1000);
    for (let i = 0; i < 3; i++) {
      await run(ORG_A, (tx) => h.service.startAttempt(tx, task.id));
      h.events.clear();
      const next = new Date(h.clock.now().getTime() + 60_000);
      await run(ORG_A, (tx) =>
        h.service.finishAttempt(tx, {
          taskId: task.id,
          result: { kind: 'skipped', reason: 'route_failed', nextAttemptAt: next },
        }),
      );
      h.clock.set(next);
    }
    expect(h.events.ofType('call_task.completed').map((e) => e.data)).toEqual([
      { task_id: task.id, campaign_id: null, outcome: 'failed', attempts: 0, call_id: null },
    ]);
  });

  it('a refused change emits nothing', async () => {
    const h = harness();
    const { task } = await heldCallback(h);
    h.events.clear();
    expect(
      await code(
        run(ORG_A, (tx) =>
          h.service.finishAttempt(tx, {
            taskId: task.id,
            result: { kind: 'called', callId: 'call_x', observed: 'busy' },
          }),
        ),
      ),
    ).toBe('conflict');
    expect(h.events.emitted).toEqual([]);
  });
});

describe('cancel (10.4 POST /v1/call-tasks/{id}/cancel)', () => {
  it('cancels a held or scheduled task, answers a cancelled one unchanged, and announces it once', async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const held = await heldCallback(h);
    h.events.clear();
    const cancelled = await run(ORG_A, (tx) => h.service.cancel(tx, held.task.id));
    expect(cancelled).toMatchObject({ status: 'cancelled', nextAttemptAt: null, outcome: null });
    expect(await run(ORG_A, (tx) => h.service.get(tx, held.task.id))).toEqual(cancelled);
    expect(await run(ORG_A, (tx) => h.service.cancel(tx, held.task.id))).toEqual(cancelled);
    expect(h.events.ofType('call_task.updated').map((e) => e.data.status)).toEqual(['cancelled']);
    expect(await run(ORG_A, (tx) => h.service.listOpenForNumber(tx, JANE))).toEqual([]);
  });

  it('refuses a task in progress or closed: conflict; an unknown one: not_found', async () => {
    const h = harness();
    const { task } = await heldCallback(h);
    h.clock.advance(CALLBACK_DELAY_SECONDS * 1000);
    await run(ORG_A, (tx) => h.service.startAttempt(tx, task.id));
    expect(await code(run(ORG_A, (tx) => h.service.cancel(tx, task.id)))).toBe('conflict');
    await run(ORG_A, (tx) =>
      h.service.finishAttempt(tx, {
        taskId: task.id,
        result: { kind: 'called', callId: 'call_c', observed: 'completed' },
      }),
    );
    expect(await code(run(ORG_A, (tx) => h.service.cancel(tx, task.id)))).toBe('conflict');
    expect(await code(run(ORG_A, (tx) => h.service.cancel(tx, 'task_missing')))).toBe('not_found');
  });
});

describe('eraseContact (12 "Erasing a person"; contracts Q273)', () => {
  it('announces each open task it cancels, once, and nothing for a closed task or a refused erase', async () => {
    const h = harness();
    const first = await heldCallback(h);
    const second = await heldCallback(h);
    const contactId = first.task.contactId;
    expect(second.task.contactId).toBe(contactId);
    h.clock.advance(CALLBACK_DELAY_SECONDS * 1000);
    await run(ORG_A, (tx) => h.service.startAttempt(tx, first.task.id));
    h.events.clear();
    expect(await code(run(ORG_A, (tx) => h.service.eraseContact(tx, contactId)))).toBe('conflict');
    expect(h.events.emitted).toEqual([]);
    await run(ORG_A, (tx) =>
      h.service.finishAttempt(tx, {
        taskId: first.task.id,
        result: { kind: 'called', callId: 'call_erase', observed: 'completed' },
      }),
    );
    h.events.clear();
    const erased = await run(ORG_A, (tx) => h.service.eraseContact(tx, contactId));
    expect([...erased.deleted].sort()).toEqual([first.task.id, second.task.id].sort());
    expect(erased.cancelled).toEqual([second.task.id]);
    expect(h.events.emitted.map((e) => [e.type, e.data])).toEqual([
      [
        'call_task.updated',
        { task_id: second.task.id, campaign_id: null, status: 'cancelled', attempts: 0, next_attempt_at: null },
      ],
    ]);
  });
});

/** The organization's `calls.task.updated.v1` events in the calls outbox, oldest first. */
async function taskEvents(orgId: OrgId) {
  const rows = await run(orgId, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .selectFrom('calls.outbox')
        .select(['aggregate_id', 'aggregate_version', 'payload'])
        .where('type', '=', 'calls.task.updated.v1')
        .orderBy('id')
        .execute(),
    ),
  );
  return rows.map((row) => {
    const payload = row.payload as { status: string; attempts: number; deleted: boolean };
    return {
      id: row.aggregate_id,
      version: Number(row.aggregate_version),
      status: payload.status,
      attempts: payload.attempts,
      deleted: payload.deleted,
    };
  });
}

describe('calls.task.updated.v1 (calls baseline header)', () => {
  it('goes to the calls outbox with the row version whenever a task is made, claimed, finished or cancelled', async () => {
    const h = harness();
    const { task } = await heldCallback(h);
    h.clock.advance(CALLBACK_DELAY_SECONDS * 1000);
    await run(ORG_A, (tx) => h.service.startAttempt(tx, task.id));
    await run(ORG_A, (tx) =>
      h.service.finishAttempt(tx, {
        taskId: task.id,
        result: { kind: 'called', callId: 'call_outbox_1', observed: 'busy' },
      }),
    );
    const other = await heldCallback(h, ORG_A, SAM);
    await run(ORG_A, (tx) => h.service.cancel(tx, other.task.id));
    const stored = await run(ORG_A, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx.selectFrom('calls.tasks').select(['id', 'version', 'source_module', 'source_id']).orderBy('id').execute(),
      ),
    );
    expect(await taskEvents(ORG_A)).toEqual([
      { id: task.id, version: 1, status: 'scheduled', attempts: 0, deleted: false },
      { id: task.id, version: 2, status: 'in_progress', attempts: 0, deleted: false },
      { id: task.id, version: 3, status: 'scheduled', attempts: 1, deleted: false },
      { id: other.task.id, version: 1, status: 'scheduled', attempts: 0, deleted: false },
      { id: other.task.id, version: 2, status: 'cancelled', attempts: 0, deleted: false },
    ]);
    // The event's version is the row's own, so a consumer can drop an older one.
    expect(Object.fromEntries(stored.map((row) => [row.id, Number(row.version)]))).toEqual({
      [task.id]: 3,
      [other.task.id]: 2,
    });
    // A callback names the message it came from as its source.
    expect(stored.every((row) => row.source_module === 'calls' && row.source_id !== null)).toBe(true);
  });

  it('nothing goes out for a refused change, and an erased task goes out as deleted', async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const { task } = await heldCallback(h);
    await code(run(ORG_A, (tx) => h.service.startAttempt(tx, 'task_missing')));
    await run(ORG_A, (tx) => h.service.eraseContact(tx, task.contactId));
    expect(await taskEvents(ORG_A)).toEqual([
      { id: task.id, version: 1, status: 'held', attempts: 0, deleted: false },
      { id: task.id, version: 2, status: 'cancelled', attempts: 0, deleted: false },
      { id: task.id, version: 3, status: 'cancelled', attempts: 0, deleted: true },
    ]);
  });
});

describe('tenant isolation (12; AGENTS.md)', () => {
  it("one organization can't read, cancel or change another's task, and its rows are hidden from it", async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const { task } = await heldCallback(h, ORG_A);
    expect(await run(ORG_B, (tx) => h.service.get(tx, task.id))).toBeNull();
    expect(await run(ORG_B, (tx) => h.service.listOpenForNumber(tx, JANE))).toEqual([]);
    expect(await code(run(ORG_B, (tx) => h.service.cancel(tx, task.id)))).toBe('not_found');
    expect(await code(run(ORG_B, (tx) => h.service.startAttempt(tx, task.id)))).toBe('not_found');
    const rows = await run(ORG_B, (tx) =>
      inModule(tx, 'calls', (trx) => trx.selectFrom('calls.tasks').select('id').execute()),
    );
    expect(rows).toEqual([]);
    const updated = await run(ORG_B, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx.updateTable('calls.tasks').set({ status: 'cancelled' }).where('id', '=', task.id).executeTakeFirst(),
      ),
    );
    expect(updated.numUpdatedRows).toBe(0n);
    expect((await run(ORG_A, (tx) => h.service.get(tx, task.id)))?.status).toBe('held');
  });

  it("a row can't be written for another organization", async () => {
    const h = harness({ mayCall: outboundDisabledMayCall });
    const { task } = await heldCallback(h, ORG_A, SAM);
    await expect(
      run(ORG_B, (tx) =>
        inModule(tx, 'calls', (trx) =>
          trx
            .insertInto('calls.tasks')
            .values({
              id: 'task_cross_org',
              org_id: ORG_A,
              contact_id: task.contactId,
              phone: SAM,
              purpose: 'callback',
              goal: 'x',
              not_before: new Date(),
              status: 'held',
            })
            .execute(),
        ),
      ),
    ).rejects.toThrow();
  });
});

describe('options', () => {
  it('refuses a callback delay that is not a finite number more than 0 (contracts Q111)', () => {
    const h = harness();
    for (const callbackDelaySeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        () => new PostgresTaskService({ callbackDelaySeconds, mayCall: outboundDisabledMayCall, deps: h.deps }),
      ).toThrow(TypeError);
    }
  });
});
