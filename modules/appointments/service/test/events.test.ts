// The appointments module's own events (db/migrations appointments baseline, "Events"):
// appointments.appointment.booked.v1 and .updated.v1, and appointments.change.requested.v1, written to
// appointments.outbox in the change's transaction; and the consumers of the calls module's events:
// appointments_call_deleted (calls.call.deleted.v1) clears what a deleted call left here, and
// appointments_call_messages is tested with the staff emails (staff-emails.test.ts).

import type { CallContext, OrgId } from '@devresponse/voice-contracts';
import { type VoiceEvent, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { addAvailabilityRule } from '../src/availability.ts';
import { callDeletedConsumer, consumers } from '../src/consumers.ts';
import { scoped } from '../src/db.ts';
import { weekdayNumber } from '../src/time.ts';
import { caller, servicesFor, testApi } from './api-harness.ts';
import {
  addService,
  appointmentDriver,
  clearAppointments,
  type Harness,
  harness,
  seedContact,
  startCall,
  verifyOnCall,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_appointments_events';
const PHONE = '+15145550161';
const TUE = '2026-12-08';

let h: Harness;
let haircut: string;
let ctx: CallContext;
let callNo = 0;

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
  h.clock.set('2026-12-07T14:00:00Z');
  await appointmentDriver(database, h).setTimeZone(ORG, 'America/Toronto');
  haircut = (
    await addService(database, h, ORG, {
      name: 'Haircut',
      description: null,
      durationMinutes: 30,
      price: null,
      priceNote: null,
      booking: 'book',
    })
  ).id;
  await withOrg(database.db, ORG, (tx) =>
    addAvailabilityRule(tx, {
      serviceId: haircut,
      weekday: weekdayNumber(TUE),
      start: '10:00',
      end: '12:00',
      slotMinutes: 30,
    }),
  );
  callNo += 1;
  ctx = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId: `call_events_${callNo}`,
    direction: 'inbound',
    taskId: null,
    phone: PHONE,
    keypad: true,
  };
  await startCall(database, ctx);
});

/** The appointment's events in the outbox, oldest first. */
async function eventsOf(orgId: OrgId, appointmentId: string) {
  return withOrg(database.db, orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('appointments.outbox')
        .select(['type', 'aggregate_type', 'aggregate_version', 'payload'])
        .where('aggregate_id', '=', appointmentId)
        .orderBy('id')
        .execute(),
    ),
  );
}

async function bookOnCall(): Promise<string> {
  const openings = await withOrg(database.db, ORG, (tx) =>
    h.appointments.findOpenings(tx, ctx, { service: 'Haircut', date_from: TUE, date_to: TUE }),
  );
  const slot = openings.slots[0]?.id ?? '';
  const booked = await withOrg(database.db, ORG, (tx) =>
    h.appointments.bookAppointment(tx, ctx, { service: 'Haircut', slot, name: 'Jane Doe', mode: 'book' }),
  );
  return booked.appointment_id ?? '';
}

describe('appointment events', () => {
  it('bookAppointment emits appointments.appointment.booked.v1 with the call as its source', async () => {
    const id = await bookOnCall();
    const events = await eventsOf(ORG, id);
    expect(events.map((e) => e.type)).toEqual(['appointments.appointment.booked.v1']);
    expect(events[0]?.aggregate_type).toBe('appointment');
    expect(events[0]?.payload).toMatchObject({
      appointment_id: id,
      status: 'booked',
      service_id: haircut,
      name: 'Jane Doe',
      source_module: 'calls',
      source_id: ctx.callId,
    });
  });

  it('a change the staff must make emits appointments.change.requested.v1; a reschedule made now, .updated.v1', async () => {
    const id = await bookOnCall();
    const contact = await withOrg(database.db, ORG, async (tx) => (await h.contacts.findByNumber(tx, PHONE))?.id ?? '');
    await verifyOnCall(database, h, ORG, ctx.callId, contact, 'pin');
    const asked = await withOrg(database.db, ORG, (tx) =>
      h.appointments.changeAppointment(tx, ctx, { appointment_id: id, action: 'cancel', mode: 'request' }),
    );
    expect(asked.result).toBe('requested');
    const openings = await withOrg(database.db, ORG, (tx) =>
      h.appointments.findOpenings(tx, ctx, { service: 'Haircut', date_from: TUE, date_to: TUE }),
    );
    const later = openings.slots.at(-1)?.id ?? '';
    const moved = await withOrg(database.db, ORG, (tx) =>
      h.appointments.changeAppointment(tx, ctx, {
        appointment_id: id,
        action: 'reschedule',
        slot: later,
        mode: 'book',
      }),
    );
    expect(moved.result).toBe('rescheduled');
    const events = await eventsOf(ORG, id);
    expect(events.map((e) => e.type)).toEqual([
      'appointments.appointment.booked.v1',
      'appointments.change.requested.v1',
      'appointments.appointment.updated.v1',
    ]);
    expect(events[1]?.payload).toMatchObject({
      appointment_id: id,
      action: 'cancel',
      slot_id: null,
      source_module: 'calls',
      source_id: ctx.callId,
    });
    expect(Number(events[2]?.aggregate_version)).toBeGreaterThan(Number(events[0]?.aggregate_version));
  });

  it('the API emits booked.v1 on create and updated.v1 on a change', async () => {
    const jane = await seedContact(database, ORG, { phone: '+15145550162', name: 'Jane Doe' });
    const api = testApi(servicesFor(database, h), {
      manager: caller(['voice.calls.manage', 'voice.calls.read'], ORG, h.clock.now()),
    });
    const created = await api.call('POST', '/v1/appointments', 'manager', {
      contact_id: jane,
      service_id: haircut,
      name: 'Jane Doe',
      starts_at: '2026-12-08T15:00:00Z',
    });
    expect(created.status).toBe(201);
    const changed = await api.call('PATCH', `/v1/appointments/${created.body.id}`, 'manager', { name: 'Jane D.' });
    expect(changed.status).toBe(200);
    const events = await eventsOf(ORG, created.body.id);
    expect(events.map((e) => e.type)).toEqual([
      'appointments.appointment.booked.v1',
      'appointments.appointment.updated.v1',
    ]);
    expect(events[1]?.payload).toMatchObject({ name: 'Jane D.', source_module: null, source_id: null });
  });
});

describe('a retried change (review item 25)', () => {
  /** An update that has nothing to do with the tool call, which still bumps the row's version. */
  async function touch(id: string): Promise<void> {
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db.updateTable('appointments.appointments').set({ reminder_call: true }).where('id', '=', id).execute(),
      ),
    );
  }

  async function change(
    id: string,
    input: { action: 'cancel' | 'reschedule'; slot?: string; mode: 'book' | 'request' },
  ) {
    return withOrg(database.db, ORG, (tx) =>
      h.appointments.changeAppointment(tx, ctx, { appointment_id: id, ...input }),
    );
  }

  async function lastSlot(): Promise<string> {
    const openings = await withOrg(database.db, ORG, (tx) =>
      h.appointments.findOpenings(tx, ctx, { service: 'Haircut', date_from: TUE, date_to: TUE }),
    );
    return openings.slots.at(-1)?.id ?? '';
  }

  it('answers a retried reschedule and cancel with their results, once, after another update of the row', async () => {
    const id = await bookOnCall();
    const contact = await withOrg(database.db, ORG, async (tx) => (await h.contacts.findByNumber(tx, PHONE))?.id ?? '');
    await verifyOnCall(database, h, ORG, ctx.callId, contact, 'pin');
    const later = await lastSlot();
    expect((await change(id, { action: 'reschedule', slot: later, mode: 'book' })).result).toBe('rescheduled');
    await touch(id);
    expect((await change(id, { action: 'reschedule', slot: later, mode: 'book' })).result).toBe('rescheduled');
    expect((await change(id, { action: 'cancel', mode: 'book' })).result).toBe('cancelled');
    await touch(id);
    expect(await change(id, { action: 'cancel', mode: 'book' })).toEqual({ result: 'cancelled', reason: null });
    expect((await eventsOf(ORG, id)).map((e) => e.type)).toEqual([
      'appointments.appointment.booked.v1',
      'appointments.appointment.updated.v1',
    ]);
    expect(h.events.emitted.map((e) => e.type)).toEqual([
      'appointment.created',
      'appointment.changed',
      'appointment.cancelled',
    ]);
  });

  it('does not ask the staff twice for a retried request, and moves back when asked to after a move', async () => {
    const id = await bookOnCall();
    const first = (await withOrg(database.db, ORG, (tx) => h.appointments.get(tx, id)))?.startsAt;
    const contact = await withOrg(database.db, ORG, async (tx) => (await h.contacts.findByNumber(tx, PHONE))?.id ?? '');
    await verifyOnCall(database, h, ORG, ctx.callId, contact, 'pin');
    expect((await change(id, { action: 'cancel', mode: 'request' })).result).toBe('requested');
    await touch(id);
    expect((await change(id, { action: 'cancel', mode: 'request' })).result).toBe('requested');
    const requested = (await eventsOf(ORG, id)).filter((e) => e.type === 'appointments.change.requested.v1');
    expect(requested).toHaveLength(1);

    // Moved to the last slot, then to the first again: the second move is made, though its input
    // matches an earlier change of this call.
    const openings = await withOrg(database.db, ORG, (tx) =>
      h.appointments.findOpenings(tx, ctx, { service: 'Haircut', date_from: TUE, date_to: TUE }),
    );
    const firstSlot = (
      await withOrg(database.db, ORG, (tx) =>
        scoped(tx, (db) =>
          db.selectFrom('appointments.appointments').select('slot_key').where('id', '=', id).executeTakeFirst(),
        ),
      )
    )?.slot_key as string;
    const later = openings.slots.at(-1)?.id ?? '';
    expect((await change(id, { action: 'reschedule', slot: later, mode: 'book' })).result).toBe('rescheduled');
    expect((await change(id, { action: 'reschedule', slot: firstSlot, mode: 'book' })).result).toBe('rescheduled');
    expect((await change(id, { action: 'reschedule', slot: later, mode: 'book' })).result).toBe('rescheduled');
    const now = await withOrg(database.db, ORG, (tx) => h.appointments.get(tx, id));
    expect(now?.startsAt.getTime()).not.toBe(first?.getTime());
    expect((await eventsOf(ORG, id)).filter((e) => e.type === 'appointments.appointment.updated.v1')).toHaveLength(3);
  });
});

describe('consumer appointments_call_deleted', () => {
  it('keeps the call’s appointments with no call named, and drops its change requests and tool changes', async () => {
    expect(consumers.map((c) => c.consumer)).toEqual(['appointments_call_messages', 'appointments_call_deleted']);
    expect(callDeletedConsumer.patterns).toEqual(['calls.call.deleted.v1']);
    const id = await bookOnCall();
    const contact = await withOrg(database.db, ORG, async (tx) => (await h.contacts.findByNumber(tx, PHONE))?.id ?? '');
    await verifyOnCall(database, h, ORG, ctx.callId, contact, 'pin');
    await withOrg(database.db, ORG, (tx) =>
      h.appointments.changeAppointment(tx, ctx, { appointment_id: id, action: 'cancel', mode: 'request' }),
    );
    const event: VoiceEvent = {
      id: '1',
      module: 'calls',
      orgId: ORG,
      type: 'calls.call.deleted.v1',
      aggregateType: 'call',
      aggregateId: ctx.callId,
      aggregateVersion: 3,
      occurredAt: h.clock.now().toISOString(),
      payload: {},
    };
    await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (trx) =>
        callDeletedConsumer.handle(trx, event, {
          tx,
          // biome-ignore lint/suspicious/noExplicitAny: the consumer reads no job
          job: {} as any,
        }),
      ),
    );
    const left = await withOrg(database.db, ORG, (tx) =>
      scoped(tx, async (db) => ({
        appointment: await db
          .selectFrom('appointments.appointments')
          .select(['source_module', 'source_id', 'status'])
          .where('id', '=', id)
          .executeTakeFirst(),
        requests: await db.selectFrom('appointments.change_requests').select('id').execute(),
        changes: await db.selectFrom('appointments.tool_changes').select('id').execute(),
      })),
    );
    expect(left.appointment).toEqual({ source_module: null, source_id: null, status: 'booked' });
    expect(left.requests).toEqual([]);
    expect(left.changes).toEqual([]);
  });
});
