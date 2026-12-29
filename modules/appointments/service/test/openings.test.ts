// What the contract suite doesn't reach: slots cut from weekly rules, rules for every service, the
// dates a rule holds, closures (QUESTIONS.md Q5), a staff member's own bookings, rules removed after
// a search, and the events booking and changes emit (10.5).

import type { CallContext, LocalDate } from '@devresponse/voice-contracts';
import { expectConcurrentTransactions } from '@devresponse/voice-contracts/suites';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { addAvailabilityRule, addStaff, removeAvailabilityRule } from '../src/availability.ts';
import { weekdayNumber } from '../src/time.ts';
import {
  addService,
  appointmentDriver,
  clearAppointments,
  type Harness,
  harness,
  seedAppointment,
  seedContact,
  startCall,
  verifyOnCall,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_appointments_openings';
const PHONE = '+15145550131';
const OTHER_PHONE = '+15145550132';
/** Tuesday 8 December 2026. */
const TUE = '2026-12-08';

let h: Harness;
let service: string;
let colour: string;
let alex: string;
let sam: string;

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
  h.clock.set('2026-12-07T14:00:00Z');
  await appointmentDriver(database, h).setTimeZone(ORG, 'America/Toronto');
  const add = async (name: string, durationMinutes: number | null) =>
    (
      await addService(database, h, ORG, {
        name,
        description: null,
        durationMinutes,
        price: null,
        priceNote: null,
        booking: 'book',
      })
    ).id;
  service = await add('Haircut', 30);
  colour = await add('Colour', 90);
  await withOrg(database.db, ORG, async (tx) => {
    alex = (await addStaff(tx, { name: 'Alex Martin' })).id;
    sam = (await addStaff(tx, { name: 'Sam Lee' })).id;
  });
});

let calls = 0;
async function call(phone = PHONE): Promise<CallContext> {
  calls += 1;
  const ctx: CallContext = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId: `call_openings_${calls}`,
    direction: 'inbound',
    taskId: null,
    phone,
    keypad: true,
  };
  await startCall(database, ctx);
  return ctx;
}

async function rule(input: Parameters<typeof addAvailabilityRule>[1]): Promise<string> {
  return withOrg(database.db, ORG, (tx) => addAvailabilityRule(tx, input));
}

async function said(ctx: CallContext, svc: string, from: LocalDate, to: LocalDate = from): Promise<string[]> {
  const { slots } = await database.driver.inTransaction(ORG, (tx) =>
    h.appointments.findOpenings(tx, ctx, { service: svc, date_from: from, date_to: to }),
  );
  return slots.map((slot) => `${slot.date} ${slot.start_time}-${slot.end_time} ${slot.staff_name ?? 'anyone'}`);
}

async function slotIds(ctx: CallContext, svc: string, date: LocalDate): Promise<string[]> {
  const { slots } = await database.driver.inTransaction(ORG, (tx) =>
    h.appointments.findOpenings(tx, ctx, { service: svc, date_from: date, date_to: date }),
  );
  return slots.map((slot) => slot.id);
}

function book(ctx: CallContext, svc: string, slot: string) {
  return database.driver.inTransaction(ORG, (tx) =>
    h.appointments.bookAppointment(tx, ctx, { service: svc, slot, name: 'Jane Doe', mode: 'book' }),
  );
}

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'answered';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

describe('slots from availability rules (8 availability_rules; QUESTIONS.md Q2)', () => {
  it("cuts a weekly window into the service's duration, dropping a last piece too short for it", async () => {
    await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '10:45' });
    const ctx = await call();
    expect(await said(ctx, service, TUE)).toEqual([
      `${TUE} 09:00-09:30 Alex Martin`,
      `${TUE} 09:30-10:00 Alex Martin`,
      `${TUE} 10:00-10:30 Alex Martin`,
    ]);
    expect(await said(ctx, colour, TUE)).toEqual([`${TUE} 09:00-10:30 Alex Martin`]);
  });

  it("a rule's slot_minutes wins over the service's duration, and a rule for one service offers nothing for another", async () => {
    await rule({ serviceId: service, weekday: weekdayNumber(TUE), start: '13:00', end: '14:00', slotMinutes: 20 });
    const ctx = await call();
    expect(await said(ctx, service, TUE)).toEqual([
      `${TUE} 13:00-13:20 anyone`,
      `${TUE} 13:20-13:40 anyone`,
      `${TUE} 13:40-14:00 anyone`,
    ]);
    expect(await said(ctx, colour, TUE)).toEqual([]);
  });

  it('holds only between valid_from and valid_to, on its weekday', async () => {
    await rule({
      staffId: sam,
      weekday: 2,
      start: '09:00',
      end: '09:30',
      validFrom: '2026-12-15',
      validTo: '2026-12-22',
    });
    const ctx = await call();
    expect(await said(ctx, service, TUE, '2026-12-31')).toEqual([
      '2026-12-15 09:00-09:30 Sam Lee',
      '2026-12-22 09:00-09:30 Sam Lee',
    ]);
  });

  it('without date_to, searches the 60-day horizon from date_from', async () => {
    await rule({ staffId: sam, weekday: 2, start: '09:00', end: '09:30', validFrom: '2027-02-02' });
    const ctx = await call();
    const { slots } = await database.driver.inTransaction(ORG, (tx) =>
      h.appointments.findOpenings(tx, ctx, { service, date_from: TUE }),
    );
    expect(slots.map((slot) => slot.date)).toEqual(['2027-02-02']);
    const later = await database.driver.inTransaction(ORG, (tx) =>
      h.appointments.findOpenings(tx, ctx, { service, date_from: '2026-12-31' }),
    );
    expect(later.slots.map((slot) => slot.date).slice(0, 2)).toEqual(['2027-02-02', '2027-02-09']);
  });

  it('offers nothing on a day a closure covers, and a slot ID from before the closure is unknown (QUESTIONS.md Q5)', async () => {
    await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '09:30' });
    const ctx = await call();
    const [before] = await slotIds(ctx, service, TUE);
    h.knowledge.setHours(ORG, {
      timeZone: 'America/Toronto',
      weekly: [],
      closures: [{ startDate: TUE, endDate: TUE, note: 'Staff training' }],
    });
    expect(await said(ctx, service, TUE, '2026-12-15')).toEqual(['2026-12-15 09:00-09:30 Alex Martin']);
    expect(await refusal(book(ctx, service, before as string))).toBe('not_found');
  });

  it('a slot ID is unknown once no rule makes the slot', async () => {
    const id = await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '09:30' });
    const ctx = await call();
    const [slot] = await slotIds(ctx, service, TUE);
    await withOrg(database.db, ORG, (tx) => removeAvailabilityRule(tx, id));
    expect(await refusal(book(ctx, service, slot as string))).toBe('not_found');
  });
});

describe("a staff member's own bookings", () => {
  it('a booking takes the slots of every service that overlap it for that staff member', async () => {
    await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '10:30' });
    const ctx = await call();
    const [longOne] = await slotIds(ctx, colour, TUE);
    await book(ctx, colour, longOne as string);
    expect(await said(ctx, service, TUE)).toEqual([]);
  });

  it('two calls booking overlapping slots of one staff member at once: one booking and one conflict', async () => {
    await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '10:30' });
    const first = await call();
    const second = await call(OTHER_PHONE);
    const [haircut] = await slotIds(first, service, TUE);
    const [colourSlot] = await slotIds(first, colour, TUE);
    await expectConcurrentTransactions(database.driver, ORG);
    const outcomes = await Promise.all([
      refusal(book(first, service, haircut as string)),
      refusal(book(second, colour, colourSlot as string)),
    ]);
    expect([...outcomes].sort()).toEqual(['answered', 'conflict']);
  });

  it("a slot with nobody named isn't taken by a staff member's booking at the same time", async () => {
    await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '09:30' });
    await rule({ weekday: weekdayNumber(TUE), start: '09:00', end: '09:30' });
    const ctx = await call();
    const all = await said(ctx, service, TUE);
    expect(all).toEqual([`${TUE} 09:00-09:30 anyone`, `${TUE} 09:00-09:30 Alex Martin`]);
    const [, alexSlot] = await slotIds(ctx, service, TUE);
    await book(ctx, service, alexSlot as string);
    expect(await said(ctx, service, TUE)).toEqual([`${TUE} 09:00-09:30 anyone`]);
  });
});

describe('slots with nobody named are one resource (QUESTIONS.md Q9a)', () => {
  it("a booking takes every other service's slot with nobody named that overlaps it", async () => {
    await rule({ serviceId: service, weekday: weekdayNumber(TUE), start: '09:00', end: '09:30' });
    await rule({ serviceId: colour, weekday: weekdayNumber(TUE), start: '09:00', end: '10:30' });
    const ctx = await call();
    const [haircut] = await slotIds(ctx, service, TUE);
    const [colourSlot] = await slotIds(ctx, colour, TUE);
    await book(ctx, service, haircut as string);
    expect(await said(ctx, colour, TUE)).toEqual([]);
    expect(await refusal(book(await call(OTHER_PHONE), colour, colourSlot as string))).toBe('conflict');
  });

  it('two calls booking overlapping slots with nobody named at once: one booking and one conflict', async () => {
    await rule({ serviceId: service, weekday: weekdayNumber(TUE), start: '09:00', end: '09:30' });
    await rule({ serviceId: colour, weekday: weekdayNumber(TUE), start: '09:00', end: '10:30' });
    const first = await call();
    const second = await call(OTHER_PHONE);
    const [haircut] = await slotIds(first, service, TUE);
    const [colourSlot] = await slotIds(first, colour, TUE);
    await expectConcurrentTransactions(database.driver, ORG);
    const outcomes = await Promise.all([
      refusal(book(first, service, haircut as string)),
      refusal(book(second, colour, colourSlot as string)),
    ]);
    expect([...outcomes].sort()).toEqual(['answered', 'conflict']);
  });

  it('an appointment the team made with nobody named takes the slots it overlaps', async () => {
    await rule({ serviceId: service, weekday: weekdayNumber(TUE), start: '09:00', end: '10:00' });
    const contact = await seedContact(database, ORG, { phone: OTHER_PHONE, name: 'Team Booking' });
    await seedAppointment(database, ORG, {
      contact,
      service,
      staff: null,
      name: 'Team Booking',
      date: TUE,
      start: '09:15',
      end: '09:45',
      status: 'booked',
    });
    expect(await said(await call(), service, TUE)).toEqual([]);
  });
});

describe('the exclusion constraints, behind the checks', () => {
  it('refuse two live appointments of one staff member at overlapping times (23P01)', async () => {
    const contact = await seedContact(database, ORG, { phone: OTHER_PHONE, name: 'Pat Doe' });
    const at = (start: string, end: string, status: 'booked' | 'cancelled' = 'booked') =>
      seedAppointment(database, ORG, { contact, service, staff: alex, name: 'Pat Doe', date: TUE, start, end, status });
    await at('09:00', '09:30');
    await expect(at('09:15', '09:45')).rejects.toMatchObject({ code: '23P01' });
    await at('09:15', '09:45', 'cancelled');
    await at('09:30', '10:00');
  });
});

describe('events (10.5)', () => {
  it('emits appointment.created, .changed, .change_requested and .cancelled in the transaction of the change', async () => {
    await rule({ staffId: alex, weekday: weekdayNumber(TUE), start: '09:00', end: '10:00' });
    const ctx = await call();
    const [first, second] = await slotIds(ctx, service, TUE);
    const { appointment_id } = await book(ctx, service, first as string);
    const contact = await database.driver.inTransaction(
      ORG,
      async (tx) => (await h.appointments.get(tx, appointment_id))?.contactId,
    );
    await verifyOnCall(database, h, ORG, ctx.callId, contact as string, 'pin');
    const change = (input: Parameters<typeof h.appointments.changeAppointment>[2]) =>
      database.driver.inTransaction(ORG, (tx) => h.appointments.changeAppointment(tx, ctx, input));
    await change({ appointment_id, action: 'reschedule', slot: second as string, mode: 'book' });
    await change({ appointment_id, action: 'confirm', mode: 'request' });
    await change({ appointment_id, action: 'cancel', mode: 'book' });
    expect(h.events.forOrg(ORG).map((event) => [event.type, event.data])).toEqual([
      ['appointment.created', { appointment_id, status: 'booked' }],
      ['appointment.changed', { appointment_id, status: 'booked' }],
      ['appointment.change_requested', { appointment_id, action: 'confirm', call_id: ctx.callId }],
      ['appointment.cancelled', { appointment_id, status: 'cancelled' }],
    ]);
  });

  it('a booking refused emits nothing', async () => {
    const ctx = await call();
    expect(await refusal(book(ctx, service, 'slot_20261208_0900_0930_AAAAAAAAAAAAAAAAAAAAAA'))).toBe('not_found');
    expect(h.events.forOrg(ORG)).toEqual([]);
  });
});
