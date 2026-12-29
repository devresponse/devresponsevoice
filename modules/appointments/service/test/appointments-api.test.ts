// `/v1/appointments` (10.4 "Appointments"): listing, booking, the detail with change requests,
// changes with If-Match, deleting, reminder calls and DR-Act-As (contracts Q241, Q242), and another
// organization's appointments (12).

import type { AppointmentId, CallContext } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import { weekdayNumber } from '../src/time.ts';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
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
const ORG = 'org_appointments_api_a';
const OTHER = 'org_appointments_api_b';
const TUE = '2026-12-08';

let h: Harness;
let api: TestApi;
let haircut: string;
let untimed: string;
let alex: string;
let jane: string;

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
  h.clock.set('2026-12-07T14:00:00Z');
  const driver = appointmentDriver(database, h);
  await driver.setTimeZone(ORG, 'America/Toronto');
  await driver.setTimeZone(OTHER, 'America/Toronto');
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
  untimed = (
    await addService(database, h, ORG, {
      name: 'Consultation',
      description: null,
      durationMinutes: null,
      price: null,
      priceNote: null,
      booking: 'request',
    })
  ).id;
  alex = await withOrg(database.db, ORG, async (tx) => (await addStaff(tx, { name: 'Alex Martin' })).id);
  jane = await seedContact(database, ORG, { phone: '+15145550151', name: 'Jane Doe' });
  const now = h.clock.now();
  api = testApi(servicesFor(database, h), {
    manager: caller(['voice.calls.manage', 'voice.calls.read'], ORG, now),
    outbound: caller(['voice.calls.manage', 'voice.calls.read', 'voice.outbound.manage'], ORG, now),
    deleter: caller(['voice.calls.read', 'voice.agents.manage'], ORG, now),
    reader: caller(['voice.calls.read'], ORG, now),
    other: caller(['voice.calls.manage', 'voice.calls.read', 'voice.agents.manage'], OTHER, now),
    operator: caller(['voice.ops.manage', 'voice.ops.read'], OPERATOR, now),
  });
});

function booking(more: Record<string, unknown> = {}) {
  return {
    contact_id: jane,
    service_id: haircut,
    staff_id: alex,
    name: 'Jane Doe',
    starts_at: '2026-12-08T15:00:00Z',
    ...more,
  };
}

describe('POST /v1/appointments', () => {
  it("books for the service's duration, booked unless said otherwise, and emits appointment.created", async () => {
    const made = await api.call('POST', '/v1/appointments', 'manager', booking());
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      contact_id: jane,
      service_id: haircut,
      staff_id: alex,
      name: 'Jane Doe',
      starts_at: '2026-12-08T15:00:00.000Z',
      ends_at: '2026-12-08T15:30:00.000Z',
      status: 'booked',
      reminder_call: false,
    });
    expect(h.events.forOrg(ORG).map((event) => [event.type, event.data])).toEqual([
      ['appointment.created', { appointment_id: made.body.id, status: 'booked' }],
    ]);
  });

  it("refuses a contact, service or staff member the organization doesn't have, and a service with no duration (QUESTIONS.md Q8)", async () => {
    expect((await api.call('POST', '/v1/appointments', 'manager', booking({ contact_id: 'con_nobody' }))).status).toBe(
      422,
    );
    expect((await api.call('POST', '/v1/appointments', 'manager', booking({ service_id: 'svc_nothing' }))).status).toBe(
      422,
    );
    expect((await api.call('POST', '/v1/appointments', 'manager', booking({ staff_id: 'stf_nobody' }))).status).toBe(
      422,
    );
    expect((await api.call('POST', '/v1/appointments', 'manager', booking({ service_id: untimed }))).status).toBe(422);
  });

  it('never books one staff member twice at the same time: conflict (QUESTIONS.md Q9)', async () => {
    expect((await api.call('POST', '/v1/appointments', 'manager', booking())).status).toBe(201);
    const again = await api.call('POST', '/v1/appointments', 'manager', booking({ starts_at: '2026-12-08T15:15:00Z' }));
    expect(again.status).toBe(409);
    const nobody = await api.call('POST', '/v1/appointments', 'manager', booking({ staff_id: null }));
    expect(nobody.status).toBe(201);
  });

  it('turns reminder calls on only with voice.outbound.manage, and never while acting as the organization (10.4; Q242)', async () => {
    expect((await api.call('POST', '/v1/appointments', 'manager', booking({ reminder_call: true }))).status).toBe(403);
    const made = await api.call('POST', '/v1/appointments', 'outbound', booking({ reminder_call: true }));
    expect(made.status).toBe(201);
    expect(made.body.reminder_call).toBe(true);
    const actAs = { 'dr-act-as': ORG };
    const staffOn = await api.call(
      'POST',
      '/v1/appointments',
      'operator',
      booking({ reminder_call: true, starts_at: '2026-12-09T15:00:00Z' }),
      actAs,
    );
    expect(staffOn.status).toBe(403);
    const staffOff = await api.call(
      'POST',
      '/v1/appointments',
      'operator',
      booking({ starts_at: '2026-12-09T15:00:00Z' }),
      actAs,
    );
    expect(staffOff.status).toBe(201);
  });

  it('a reader may list but not book', async () => {
    expect((await api.call('POST', '/v1/appointments', 'reader', booking())).status).toBe(403);
    expect((await api.call('GET', '/v1/appointments', 'reader')).status).toBe(200);
  });
});

describe('GET /v1/appointments', () => {
  it('lists soonest first, by status and time, a page at a time', async () => {
    for (const day of ['10', '08', '09']) {
      await api.call('POST', '/v1/appointments', 'manager', booking({ starts_at: `2026-12-${day}T15:00:00Z` }));
    }
    const first = await api.call('GET', '/v1/appointments?limit=2', 'reader');
    expect(first.body.items.map((item: { starts_at: string }) => item.starts_at.slice(0, 10))).toEqual([
      '2026-12-08',
      '2026-12-09',
    ]);
    const second = await api.call('GET', `/v1/appointments?limit=2&cursor=${first.body.next_cursor}`, 'reader');
    expect(second.body.items.map((item: { starts_at: string }) => item.starts_at.slice(0, 10))).toEqual(['2026-12-10']);
    expect(second.body.next_cursor).toBeNull();
    const window = await api.call(
      'GET',
      '/v1/appointments?from=2026-12-09T00:00:00Z&to=2026-12-10T00:00:00Z&status=booked',
      'reader',
    );
    expect(window.body.items).toHaveLength(1);
    expect((await api.call('GET', '/v1/appointments?status=cancelled', 'reader')).body.items).toEqual([]);
  });
});

describe('GET /v1/appointments/{id}', () => {
  it('lists the changes callers asked for that wait for the staff, oldest first (Q241)', async () => {
    await withOrg(database.db, ORG, (tx) =>
      addAvailabilityRule(tx, {
        serviceId: haircut,
        staffId: alex,
        weekday: weekdayNumber(TUE),
        start: '10:00',
        end: '10:30',
      }),
    );
    const call: CallContext = {
      orgId: ORG,
      agentId: `agt_${ORG}`,
      callId: 'call_api_requests',
      direction: 'inbound',
      taskId: null,
      phone: '+15145550151',
      keypad: true,
    };
    await startCall(database, call);
    const { slots } = await database.driver.inTransaction(ORG, (tx) =>
      h.appointments.findOpenings(tx, call, { service: haircut, date_from: TUE, date_to: TUE }),
    );
    const { appointment_id } = await database.driver.inTransaction(ORG, (tx) =>
      h.appointments.bookAppointment(tx, call, {
        service: haircut,
        slot: slots[0]?.id as string,
        name: 'Jane Doe',
        mode: 'book',
      }),
    );
    await verifyOnCall(database, h, ORG, call.callId, jane, 'pin');
    await database.driver.inTransaction(ORG, (tx) =>
      h.appointments.changeAppointment(tx, call, { appointment_id, action: 'cancel', mode: 'request' }),
    );
    const detail = await api.call('GET', `/v1/appointments/${appointment_id}`, 'reader');
    expect(detail.status).toBe(200);
    expect(typeof detail.body.change_requests[0]?.id).toBe('string');
    expect(detail.body.change_requests).toEqual([
      {
        id: detail.body.change_requests[0]?.id,
        action: 'cancel',
        slot_id: null,
        call_id: call.callId,
        requested_at: '2026-12-07T14:00:00.000Z',
      },
    ]);
    expect(detail.etag).not.toBeNull();
    // Deleting it takes its change requests with it.
    expect((await api.call('DELETE', `/v1/appointments/${appointment_id}`, 'deleter')).status).toBe(204);
    expect(await database.driver.inTransaction(ORG, (tx) => h.appointments.changeRequests(tx, appointment_id))).toEqual(
      [],
    );
  });

  it("answers 404 for another organization's appointment", async () => {
    const made = await api.call('POST', '/v1/appointments', 'manager', booking());
    expect((await api.call('GET', `/v1/appointments/${made.body.id}`, 'other')).status).toBe(404);
    expect((await api.call('PATCH', `/v1/appointments/${made.body.id}`, 'other', { status: 'cancelled' })).status).toBe(
      404,
    );
    expect((await api.call('DELETE', `/v1/appointments/${made.body.id}`, 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/appointments', 'other')).body.items).toEqual([]);
  });
});

describe('PATCH /v1/appointments/{id}', () => {
  async function made(): Promise<{ id: AppointmentId; etag: string }> {
    const created = await api.call('POST', '/v1/appointments', 'manager', booking());
    const read = await api.call('GET', `/v1/appointments/${created.body.id}`, 'reader');
    return { id: created.body.id, etag: read.etag as string };
  }

  it('moves it keeping its length, with If-Match, and emits appointment.changed', async () => {
    const { id, etag } = await made();
    const moved = await api.call(
      'PATCH',
      `/v1/appointments/${id}`,
      'manager',
      { starts_at: '2026-12-08T17:00:00Z' },
      { 'if-match': etag },
    );
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ starts_at: '2026-12-08T17:00:00.000Z', ends_at: '2026-12-08T17:30:00.000Z' });
    const stale = await api.call(
      'PATCH',
      `/v1/appointments/${id}`,
      'manager',
      { name: 'J. Doe' },
      { 'if-match': etag },
    );
    expect(stale.status).toBe(412);
    expect(h.events.forOrg(ORG).map((event) => event.type)).toEqual(['appointment.created', 'appointment.changed']);
  });

  it('cancels it with status, emitting appointment.cancelled, and refuses turning reminder calls on without the permission', async () => {
    const { id } = await made();
    expect((await api.call('PATCH', `/v1/appointments/${id}`, 'manager', { reminder_call: true })).status).toBe(403);
    const cancelled = await api.call('PATCH', `/v1/appointments/${id}`, 'manager', { status: 'cancelled' });
    expect(cancelled.body.status).toBe('cancelled');
    expect(h.events.forOrg(ORG).map((event) => event.type)).toEqual(['appointment.created', 'appointment.cancelled']);
    // The time is free again for that staff member.
    expect((await api.call('POST', '/v1/appointments', 'manager', booking())).status).toBe(201);
  });

  it('refuses moving onto another appointment of the same staff member: conflict', async () => {
    await api.call('POST', '/v1/appointments', 'manager', booking({ starts_at: '2026-12-08T17:00:00Z' }));
    const { id } = await made();
    expect(
      (await api.call('PATCH', `/v1/appointments/${id}`, 'manager', { starts_at: '2026-12-08T17:10:00Z' })).status,
    ).toBe(409);
  });

  it('lets staff acting as the organization change it, but not turn on a reminder call (Q242)', async () => {
    const { id } = await made();
    const actAs = { 'dr-act-as': ORG };
    expect((await api.call('PATCH', `/v1/appointments/${id}`, 'operator', { name: 'Jane D.' }, actAs)).status).toBe(
      200,
    );
    expect((await api.call('PATCH', `/v1/appointments/${id}`, 'operator', { reminder_call: true }, actAs)).status).toBe(
      403,
    );
  });
});

describe('DELETE /v1/appointments/{id}', () => {
  it('deletes it for good, with its change requests, and needs voice.calls.read with voice.agents.manage', async () => {
    const created = await api.call('POST', '/v1/appointments', 'manager', booking());
    expect((await api.call('DELETE', `/v1/appointments/${created.body.id}`, 'manager')).status).toBe(403);
    expect((await api.call('DELETE', `/v1/appointments/${created.body.id}`, 'deleter')).status).toBe(204);
    expect((await api.call('GET', `/v1/appointments/${created.body.id}`, 'reader')).status).toBe(404);
    expect(h.events.forOrg(ORG).map((event) => event.type)).toEqual(['appointment.created', 'appointment.cancelled']);
  });
});
