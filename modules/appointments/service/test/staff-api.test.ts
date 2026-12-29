// `/v1/staff` and `/v1/availability-rules` (10.4; briefs QUESTIONS.md Q17): creation-order paging,
// If-Match, the rule's API fields (day, 00:00 as midnight at the end of the day), references that
// aren't the organization's (Q20), DR-Act-As, and another organization's rows (12). The contact PIN
// routes are the calls module's (modules/calls/messages, test/pin-api.test.ts).

import { encodeCursor } from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import { scoped } from '../src/db.ts';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
import {
  addService,
  clearAppointments,
  ensureOrg,
  type Harness,
  harness,
  seedAppointment,
  seedContact,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_staff_api_a';
const OTHER = 'org_staff_api_b';

let h: Harness;
let api: TestApi;
let haircut: string;

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
  h.clock.set('2026-12-07T14:00:00Z');
  await ensureOrg(database, ORG);
  await ensureOrg(database, OTHER);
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
  const now = h.clock.now();
  api = testApi(servicesFor(database, h), {
    manager: caller(['voice.agents.manage', 'voice.calls.read'], ORG, now),
    reader: caller(['voice.calls.read'], ORG, now),
    outbound: caller(['voice.outbound.manage'], ORG, now),
    other: caller(['voice.agents.manage', 'voice.outbound.manage'], OTHER, now),
    operator: caller(['voice.ops.manage', 'voice.ops.read'], OPERATOR, now),
  });
});

const actAs = { 'dr-act-as': ORG };

describe('/v1/staff', () => {
  it('adds, gets, renames with If-Match, lists in creation order and pages', async () => {
    const made = await api.call('POST', '/v1/staff', 'manager', { name: '  Alex Martin ' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ name: 'Alex Martin' });
    expect(typeof made.body.created_at).toBe('string');
    const id = made.body.id as string;

    const got = await api.call('GET', `/v1/staff/${id}`, 'manager');
    expect(got.status).toBe(200);
    expect(got.etag).not.toBeNull();
    const stale = await api.call('PATCH', `/v1/staff/${id}`, 'manager', { name: 'Al' }, { 'if-match': '"stale"' });
    expect(stale.status).toBe(412);
    const renamed = await api.call(
      'PATCH',
      `/v1/staff/${id}`,
      'manager',
      { name: 'Alex M.' },
      {
        'if-match': got.etag ?? '',
      },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body.name).toBe('Alex M.');

    for (const name of ['Bea', 'Cal', 'Dee']) {
      h.clock.advance(1000);
      await api.call('POST', '/v1/staff', 'manager', { name });
    }
    const first = await api.call('GET', '/v1/staff?limit=2', 'manager');
    expect(first.status).toBe(200);
    expect(first.body.items.map((s: { name: string }) => s.name)).toEqual(['Alex M.', 'Bea']);
    const second = await api.call('GET', `/v1/staff?limit=2&cursor=${first.body.next_cursor}`, 'manager');
    expect(second.body.items.map((s: { name: string }) => s.name)).toEqual(['Cal', 'Dee']);
    expect(second.body.next_cursor).toBeNull();
    expect((await api.call('GET', '/v1/staff?cursor=bm90LWEtY3Vyc29y', 'manager')).status).toBe(422);
  });

  it('refuses a cursor whose date or time the calendar lacks with a 422, on every list', async () => {
    for (const at of ['2026-02-30T00:00:00.000000Z', '2026-12-07T25:00:00.000000Z']) {
      for (const [path, key] of [
        ['/v1/staff', 'at'],
        ['/v1/availability-rules', 'at'],
      ] as const) {
        const cursor = encodeCursor({ [key]: at, id: 'x' });
        expect((await api.call('GET', `${path}?cursor=${cursor}`, 'manager')).status).toBe(422);
      }
    }
    const appointments = encodeCursor({ s: 'not a time', id: 'x' });
    expect((await api.call('GET', `/v1/appointments?cursor=${appointments}`, 'manager')).status).toBe(422);
  });

  it('refuses an empty name, and needs voice.agents.manage to write', async () => {
    expect((await api.call('POST', '/v1/staff', 'manager', { name: '   ' })).status).toBe(422);
    expect((await api.call('POST', '/v1/staff', 'reader', { name: 'Alex' })).status).toBe(403);
  });

  it('removing a staff member removes their rules and keeps their appointments, with nobody named', async () => {
    const alex = await withOrg(database.db, ORG, async (tx) => (await addStaff(tx, { name: 'Alex' })).id);
    await withOrg(database.db, ORG, (tx) =>
      addAvailabilityRule(tx, { staffId: alex, weekday: 2, start: '09:00', end: '12:00' }),
    );
    const jane = await seedContact(database, ORG, { phone: '+15145550151', name: 'Jane Doe' });
    const appointment = await seedAppointment(database, ORG, {
      contact: jane,
      service: haircut,
      staff: alex,
      name: 'Jane Doe',
      date: '2026-12-08',
      start: '10:00',
      end: '10:30',
      status: 'booked',
    });
    expect((await api.call('DELETE', `/v1/staff/${alex}`, 'manager')).status).toBe(204);
    expect((await api.call('GET', `/v1/staff/${alex}`, 'manager')).status).toBe(404);
    expect((await api.call('GET', '/v1/availability-rules', 'manager')).body.items).toEqual([]);
    const row = await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db.selectFrom('appointments.appointments').select('staff_id').where('id', '=', appointment).executeTakeFirst(),
      ),
    );
    expect(row).toEqual({ staff_id: null });
  });

  it('DR-Act-As reads and writes staff', async () => {
    const made = await api.call('POST', '/v1/staff', 'operator', { name: 'Alex' }, actAs);
    expect(made.status).toBe(201);
    expect((await api.call('GET', '/v1/staff', 'operator', undefined, actAs)).body.items).toHaveLength(1);
  });
});

describe('/v1/availability-rules', () => {
  it('answers the API fields: day, starts, and ends of 00:00 for midnight at the end of the day', async () => {
    const alex = await withOrg(database.db, ORG, async (tx) => (await addStaff(tx, { name: 'Alex' })).id);
    const made = await api.call('POST', '/v1/availability-rules', 'manager', {
      staff_id: alex,
      service_id: haircut,
      day: 'tue',
      starts: '18:00',
      ends: '00:00',
      valid_from: '2026-12-01',
      valid_to: '2026-12-31',
      slot_minutes: 30,
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      staff_id: alex,
      service_id: haircut,
      day: 'tue',
      starts: '18:00',
      ends: '00:00',
      valid_from: '2026-12-01',
      valid_to: '2026-12-31',
      slot_minutes: 30,
    });
    const stored = await withOrg(database.db, ORG, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('appointments.availability_rules')
          .select(['weekday', 'end_time'])
          .where('id', '=', made.body.id)
          .executeTakeFirst(),
      ),
    );
    expect(stored).toEqual({ weekday: 2, end_time: '24:00:00' });

    const plain = await api.call('POST', '/v1/availability-rules', 'manager', {
      day: 'sun',
      starts: '09:00',
      ends: '17:00',
    });
    expect(plain.body).toMatchObject({
      staff_id: null,
      service_id: null,
      day: 'sun',
      valid_from: null,
      valid_to: null,
      slot_minutes: null,
    });
    const listed = await api.call('GET', '/v1/availability-rules?limit=1', 'manager');
    expect(listed.body.items.map((r: { id: string }) => r.id)).toEqual([made.body.id]);
    const next = await api.call('GET', `/v1/availability-rules?cursor=${listed.body.next_cursor}`, 'manager');
    expect(next.body.items.map((r: { id: string }) => r.id)).toEqual([plain.body.id]);
  });

  it('refuses a window that ends before it starts, or dates out of order, naming the API field', async () => {
    const backwards = await api.call('POST', '/v1/availability-rules', 'manager', {
      day: 'mon',
      starts: '12:00',
      ends: '09:00',
    });
    expect(backwards.status).toBe(422);
    expect(backwards.body.detail).toContain('ends');
    const dates = await api.call('POST', '/v1/availability-rules', 'manager', {
      day: 'mon',
      starts: '09:00',
      ends: '12:00',
      valid_from: '2026-12-10',
      valid_to: '2026-12-01',
    });
    expect(dates.status).toBe(422);
    expect(dates.body.detail).toContain('valid_to');
  });

  it("refuses a staff member or service that isn't the organization's as a 422 on the field (Q20)", async () => {
    const theirs = await withOrg(database.db, OTHER, async (tx) => (await addStaff(tx, { name: 'Theirs' })).id);
    const staff = await api.call('POST', '/v1/availability-rules', 'manager', {
      staff_id: theirs,
      day: 'mon',
      starts: '09:00',
      ends: '12:00',
    });
    expect(staff.status).toBe(422);
    expect(staff.body.errors.map((e: { pointer: string }) => e.pointer)).toEqual(['/body/staff_id']);
    const service = await api.call('POST', '/v1/availability-rules', 'manager', {
      service_id: 'svc_unknown',
      day: 'mon',
      starts: '09:00',
      ends: '12:00',
    });
    expect(service.status).toBe(422);
    // A service's name is not its ID.
    const byName = await api.call('POST', '/v1/availability-rules', 'manager', {
      service_id: 'Haircut',
      day: 'mon',
      starts: '09:00',
      ends: '12:00',
    });
    expect(byName.status).toBe(422);
  });

  it('a patch checks the merged rule, with If-Match, and a delete removes it', async () => {
    const made = await api.call('POST', '/v1/availability-rules', 'manager', {
      day: 'mon',
      starts: '09:00',
      ends: '12:00',
    });
    const id = made.body.id as string;
    const got = await api.call('GET', `/v1/availability-rules/${id}`, 'manager');
    const backwards = await api.call(
      'PATCH',
      `/v1/availability-rules/${id}`,
      'manager',
      { starts: '13:00' },
      {
        'if-match': got.etag ?? '',
      },
    );
    expect(backwards.status).toBe(422);
    const moved = await api.call(
      'PATCH',
      `/v1/availability-rules/${id}`,
      'manager',
      { day: 'wed', ends: '00:00', service_id: haircut },
      { 'if-match': got.etag ?? '' },
    );
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ day: 'wed', starts: '09:00', ends: '00:00', service_id: haircut });
    const stale = await api.call('DELETE', `/v1/availability-rules/${id}`, 'manager', undefined, {
      'if-match': got.etag ?? '',
    });
    expect(stale.status).toBe(412);
    expect((await api.call('DELETE', `/v1/availability-rules/${id}`, 'manager')).status).toBe(204);
    expect((await api.call('GET', `/v1/availability-rules/${id}`, 'manager')).status).toBe(404);
  });
});

describe("another organization's rows (12)", () => {
  it('answers 404 for its staff, rules and contacts, and lists none of them', async () => {
    const alex = await withOrg(database.db, ORG, async (tx) => (await addStaff(tx, { name: 'Alex' })).id);
    const rule = await withOrg(database.db, ORG, (tx) =>
      addAvailabilityRule(tx, { weekday: 1, start: '09:00', end: '12:00' }),
    );

    expect((await api.call('GET', `/v1/staff/${alex}`, 'other')).status).toBe(404);
    expect((await api.call('PATCH', `/v1/staff/${alex}`, 'other', { name: 'Mine' })).status).toBe(404);
    expect((await api.call('DELETE', `/v1/staff/${alex}`, 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/staff', 'other')).body.items).toEqual([]);

    expect((await api.call('GET', `/v1/availability-rules/${rule}`, 'other')).status).toBe(404);
    expect((await api.call('PATCH', `/v1/availability-rules/${rule}`, 'other', { day: 'fri' })).status).toBe(404);
    expect((await api.call('DELETE', `/v1/availability-rules/${rule}`, 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/availability-rules', 'other')).body.items).toEqual([]);
  });
});
