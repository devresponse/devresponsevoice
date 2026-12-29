// Time zone and DST tests (20.5 W1-APPT "Time zone and DST tests"; contracts Q22): openings from
// weekly availability rules and the bookings made on them, across both clock changes, in a zone with
// daylight time (Toronto), one without (Tokyo), one with a half-hour offset and none (Kolkata) and
// one with a half-hour offset and daylight time (Adelaide). Plus time.ts on its own.

import type { CallContext, LocalDate, OrgId, TimeZone } from '@devresponse/voice-contracts';
import { FindOpeningsOutputSchema } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import { instantsOf, localDateOf, slotSpan, startOfDay, wallClock, weekdayNumber } from '../src/time.ts';
import { appointmentDriver, clearAppointments, type Harness, harness, startCall } from './helpers.ts';
import { addService } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_appointments_tz';
const PHONE = '+15145550121';

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
});

/** Organization ORG in `timeZone`, with one service booked at once, a staff member and a call. */
async function world(timeZone: TimeZone, now: string): Promise<{ service: string; staff: string; call: CallContext }> {
  h.clock.set(now);
  const driver = appointmentDriver(database, h);
  await driver.setTimeZone(ORG, timeZone);
  const service = (await addService(database, h, ORG, {
    name: 'Haircut',
    description: null,
    durationMinutes: 30,
    price: null,
    priceNote: null,
    booking: 'book',
  })).id;
  const staff = await withOrg(database.db, ORG, async (tx) => (await addStaff(tx, { name: 'Alex Martin' })).id);
  const call: CallContext = {
    orgId: ORG,
    agentId: `agt_${ORG}`,
    callId: `call_tz_${timeZone.replace('/', '_')}_${Date.parse(now)}`,
    direction: 'inbound',
    taskId: null,
    phone: PHONE,
    keypad: true,
  };
  await startCall(database, call);
  return { service, staff, call };
}

/** A weekly rule on the weekday of `date`, cut into the service's 30-minute slots. */
async function weekly(
  orgId: OrgId,
  input: { service: string; staff: string; date: LocalDate; start: string; end: string },
) {
  await withOrg(database.db, orgId, (tx) =>
    addAvailabilityRule(tx, {
      serviceId: input.service,
      staffId: input.staff,
      weekday: weekdayNumber(input.date),
      start: input.start,
      end: input.end,
    }),
  );
}

async function openings(call: CallContext, service: string, date: LocalDate) {
  const output = await database.driver.inTransaction(ORG, (tx) =>
    h.appointments.findOpenings(tx, call, { service, date_from: date, date_to: date }),
  );
  return FindOpeningsOutputSchema.parse(output).slots;
}

/** Books every slot offered on the date and answers each one's start and length. */
async function bookAll(call: CallContext, service: string, date: LocalDate): Promise<Array<[string, string, number]>> {
  const booked: Array<[string, string, number]> = [];
  for (const slot of await openings(call, service, date)) {
    const { appointment_id } = await database.driver.inTransaction(ORG, (tx) =>
      h.appointments.bookAppointment(tx, call, { service, slot: slot.id, name: 'Jane Doe', mode: 'book' }),
    );
    const record = await database.driver.inTransaction(ORG, (tx) => h.appointments.get(tx, appointment_id));
    if (record === null) throw new Error('booked appointment not found');
    booked.push([
      slot.start_time,
      record.startsAt.toISOString(),
      (record.endsAt.getTime() - record.startsAt.getTime()) / 60_000,
    ]);
  }
  return booked;
}

describe('openings and bookings across clock changes (Q22; 20.5 W1-APPT)', () => {
  it('Toronto springs forward on Sunday 8 March 2026: no slot at 02:00 to 02:59, none ending at 02:00, the rest at EST then EDT', async () => {
    const w = await world('America/Toronto', '2026-03-06T15:00:00Z');
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-03-08', start: '00:00', end: '04:00' });
    expect(await bookAll(w.call, w.service, '2026-03-08')).toEqual([
      ['00:00', '2026-03-08T05:00:00.000Z', 30],
      ['00:30', '2026-03-08T05:30:00.000Z', 30],
      ['01:00', '2026-03-08T06:00:00.000Z', 30],
      ['03:00', '2026-03-08T07:00:00.000Z', 30],
      ['03:30', '2026-03-08T07:30:00.000Z', 30],
    ]);
  });

  it('Toronto falls back on Sunday 1 November 2026: no slot starting or ending at 01:00 to 01:59, the rest at EDT then EST', async () => {
    const w = await world('America/Toronto', '2026-10-30T14:00:00Z');
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-11-01', start: '00:00', end: '03:30' });
    expect(await bookAll(w.call, w.service, '2026-11-01')).toEqual([
      ['00:00', '2026-11-01T04:00:00.000Z', 30],
      ['02:00', '2026-11-01T07:00:00.000Z', 30],
      ['02:30', '2026-11-01T07:30:00.000Z', 30],
      ['03:00', '2026-11-01T08:00:00.000Z', 30],
    ]);
  });

  it('a weekly rule keeps its wall-clock times on both sides of a change: 09:00 is 14:00Z in winter and 13:00Z in summer', async () => {
    const w = await world('America/Toronto', '2026-03-06T15:00:00Z');
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-03-07', start: '09:00', end: '09:30' });
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-03-08', start: '09:00', end: '09:30' });
    expect(await bookAll(w.call, w.service, '2026-03-07')).toEqual([['09:00', '2026-03-07T14:00:00.000Z', 30]]);
    expect(await bookAll(w.call, w.service, '2026-03-08')).toEqual([['09:00', '2026-03-08T13:00:00.000Z', 30]]);
    expect(await bookAll(w.call, w.service, '2026-03-14')).toEqual([['09:00', '2026-03-14T13:00:00.000Z', 30]]);
  });

  it('Tokyo has no daylight time: every slot of the night Toronto springs forward is offered', async () => {
    const w = await world('Asia/Tokyo', '2026-03-06T15:00:00Z');
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-03-08', start: '01:00', end: '03:30' });
    const booked = await bookAll(w.call, w.service, '2026-03-08');
    expect(booked.map(([start]) => start)).toEqual(['01:00', '01:30', '02:00', '02:30', '03:00']);
    expect(booked[0]).toEqual(['01:00', '2026-03-07T16:00:00.000Z', 30]);
  });

  it('Kolkata is UTC+05:30 all year: slots start on the half hour of UTC', async () => {
    const w = await world('Asia/Kolkata', '2026-11-01T00:00:00Z');
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-11-01', start: '09:00', end: '10:00' });
    expect(await bookAll(w.call, w.service, '2026-11-01')).toEqual([
      ['09:00', '2026-11-01T03:30:00.000Z', 30],
      ['09:30', '2026-11-01T04:00:00.000Z', 30],
    ]);
  });

  it('Adelaide (UTC+09:30, +10:30 in summer) falls back on 5 April 2026 and springs forward on 4 October 2026', async () => {
    const back = await world('Australia/Adelaide', '2026-04-03T00:00:00Z');
    await weekly(ORG, { service: back.service, staff: back.staff, date: '2026-04-05', start: '01:00', end: '04:00' });
    expect(await bookAll(back.call, back.service, '2026-04-05')).toEqual([
      ['01:00', '2026-04-04T14:30:00.000Z', 30],
      ['03:00', '2026-04-04T17:30:00.000Z', 30],
      ['03:30', '2026-04-04T18:00:00.000Z', 30],
    ]);
    h.clock.set('2026-10-02T00:00:00Z');
    expect(await bookAll(back.call, back.service, '2026-10-04')).toEqual([
      ['01:00', '2026-10-03T15:30:00.000Z', 30],
      ['03:00', '2026-10-03T16:30:00.000Z', 30],
      ['03:30', '2026-10-03T17:00:00.000Z', 30],
    ]);
  });

  it("reads today in the organization's zone: at 23:30 Toronto time (04:30 UTC the next day) the day's earlier slot is gone and the one starting now is offered", async () => {
    const w = await world('America/Toronto', '2026-12-08T04:30:00Z');
    await weekly(ORG, { service: w.service, staff: w.staff, date: '2026-12-07', start: '23:00', end: '24:00' });
    expect((await openings(w.call, w.service, '2026-12-07')).map((slot) => [slot.start_time, slot.end_time])).toEqual([
      ['23:30', '24:00'],
    ]);
  });
});

describe('time.ts', () => {
  it('answers no instant for a skipped time, two for a repeated one, one otherwise', () => {
    expect(instantsOf('2026-03-08', 150, 'America/Toronto')).toEqual([]);
    expect(instantsOf('2026-11-01', 90, 'America/Toronto').map((d) => d.toISOString())).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:30:00.000Z',
    ]);
    expect(instantsOf('2026-12-07', 540, 'America/Toronto').map((d) => d.toISOString())).toEqual([
      '2026-12-07T14:00:00.000Z',
    ]);
    expect(instantsOf('2026-12-07', 1440, 'America/Toronto').map((d) => d.toISOString())).toEqual([
      '2026-12-08T05:00:00.000Z',
    ]);
  });

  it('leaves out a slot that contains a clock change, and keeps the same slot on another day', () => {
    expect(slotSpan('2026-03-08', 90, 210, 'America/Toronto')).toBeNull();
    expect(slotSpan('2026-03-15', 90, 210, 'America/Toronto')).not.toBeNull();
    expect(slotSpan('2026-11-01', 30, 150, 'America/Toronto')).toBeNull();
  });

  it("starts a day at the first minute that happens, where the clocks skip midnight (Santiago's spring)", () => {
    // Chile springs forward at 00:00 on Sunday 6 September 2026: the day starts at 01:00.
    expect(startOfDay('2026-09-06', 'America/Santiago').toISOString()).toBe('2026-09-06T04:00:00.000Z');
    expect(wallClock(startOfDay('2026-09-06', 'America/Santiago'), 'America/Santiago').time).toBe('01:00');
  });

  it('reads the local date of an instant in the zone', () => {
    expect(localDateOf(new Date('2026-12-08T03:30:00Z'), 'America/Toronto')).toBe('2026-12-07');
    expect(localDateOf(new Date('2026-12-08T03:30:00Z'), 'Asia/Tokyo')).toBe('2026-12-08');
  });
});
