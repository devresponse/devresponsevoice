// The service catalogue (appointments.services), moved here from the knowledge package: the store's
// order and lookup (as KnowledgeService.getServices and findService read them before), its checks,
// `/v1/services` through the API kit with the same JSON and checks, another organization's rows, and
// the events appointments.service.created.v1, .updated.v1 and .deleted.v1, whose `service` is exactly
// what `GET /v1/services/{id}` answers.

import type { OfferedService, OrgId } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { scoped } from '../src/db.ts';
import { checkedService, ServiceStore } from '../src/services.ts';
import { caller, servicesFor, type TestApi, testApi } from './api-harness.ts';
import { clearAppointments, ensureOrg, type Harness, harness } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_services_a';
const ORG_B = 'org_services_b';

const HAIRCUT: Omit<OfferedService, 'id'> = {
  name: 'Haircut',
  description: 'A wash, cut and style.',
  durationMinutes: 45,
  price: { amountMinor: 4000, currency: 'CAD' },
  priceNote: null,
  booking: 'book',
};

let h: Harness;
let api: TestApi;

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  h = harness();
  h.clock.set('2026-12-09T09:00:00Z');
  await ensureOrg(database, ORG_A);
  await ensureOrg(database, ORG_B);
  const now = h.clock.now();
  api = testApi(servicesFor(database, h), {
    manager: caller(['voice.agents.manage', 'voice.calls.read'], ORG_A, now),
    other: caller(['voice.agents.manage'], ORG_B, now),
    reader: caller(['voice.calls.read'], ORG_A, now),
  });
});

async function addServices(orgId: OrgId, services: Array<Omit<OfferedService, 'id'>>): Promise<string[]> {
  const store = new ServiceStore({ now: h.clock.now });
  return withOrg(database.db, orgId, (tx) =>
    scoped(tx, async () => {
      const added: string[] = [];
      for (const service of services) added.push((await store.create(tx, checkedService(service))).id);
      return added;
    }),
  );
}

/** The service's events in the organization's outbox, oldest first. */
async function serviceEvents(orgId: OrgId, serviceId: string) {
  return withOrg(database.db, orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('appointments.outbox')
        .select(['type', 'aggregate_id', 'payload'])
        .where('org_id', '=', orgId)
        .where('type', 'like', 'appointments.service.%')
        .where('aggregate_id', '=', serviceId)
        .orderBy('id')
        .execute(),
    ),
  );
}

describe('ServiceStore', () => {
  it('lists services in the order added; find finds by ID or by a name only one service has', async () => {
    const store = new ServiceStore({ now: h.clock.now });
    const [haircut, consultation] = await addServices(ORG_A, [
      HAIRCUT,
      { ...HAIRCUT, name: 'Consultation', price: null, priceNote: 'free', durationMinutes: null, booking: 'request' },
      { ...HAIRCUT, name: 'consultation ', booking: 'none' },
    ]);
    const listed = await withOrg(database.db, ORG_A, (tx) => scoped(tx, () => store.list(tx)));
    expect(listed.map((s) => s.name)).toEqual(['Haircut', 'Consultation', 'consultation ']);
    expect(listed[0]).toEqual({ id: haircut, ...HAIRCUT });
    expect(haircut?.startsWith('svc_')).toBe(true);
    await withOrg(database.db, ORG_A, (tx) =>
      scoped(tx, async () => {
        expect((await store.find(tx, haircut ?? ''))?.name).toBe('Haircut');
        expect((await store.find(tx, '  HAIRCUT '))?.id).toBe(haircut);
        expect((await store.find(tx, consultation ?? ''))?.priceNote).toBe('free');
        expect(await store.find(tx, 'Consultation')).toBeNull();
        expect(await store.find(tx, 'Massage')).toBeNull();
      }),
    );
    await withOrg(database.db, ORG_B, (tx) =>
      scoped(tx, async () => {
        expect(await store.find(tx, haircut ?? '')).toBeNull();
        expect(await store.list(tx)).toEqual([]);
      }),
    );
  });

  it('checks services as the tools show them', () => {
    expect(() => checkedService({ ...HAIRCUT, price: { amountMinor: -1, currency: 'CAD' } })).toThrow();
    expect(checkedService(HAIRCUT).name).toBe('Haircut');
  });
});

describe('/v1/services', () => {
  it('a service made through the API is what the store lists, with no single price', async () => {
    const created = await api.call('POST', '/v1/services', 'manager', {
      name: 'Haircut',
      duration_minutes: 45,
      booking: 'book',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Haircut', description: null, duration_minutes: 45, booking: 'book' });
    expect(created.body.id.startsWith('svc_')).toBe(true);
    const store = new ServiceStore({ now: h.clock.now });
    const listed = await withOrg(database.db, ORG_A, (tx) => scoped(tx, () => store.list(tx)));
    expect(listed).toEqual([
      {
        id: created.body.id,
        name: 'Haircut',
        description: null,
        durationMinutes: 45,
        price: null,
        priceNote: null,
        booking: 'book',
      },
    ]);
    const patched = await api.call('PATCH', `/v1/services/${created.body.id}`, 'manager', { booking: 'request' });
    expect(patched.status).toBe(200);
    expect(patched.body.booking).toBe('request');
  });

  it('takes a price and a price note on create and patch', async () => {
    const created = await api.call('POST', '/v1/services', 'manager', {
      name: 'Colour',
      duration_minutes: 90,
      price: { amount_minor: 8500, currency: 'CAD' },
      price_note: 'from $85',
      booking: 'book',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ price: { amount_minor: 8500, currency: 'CAD' }, price_note: 'from $85' });
    const cleared = await api.call('PATCH', `/v1/services/${created.body.id}`, 'manager', { price: null });
    expect(cleared.body).toMatchObject({ price: null, price_note: 'from $85' });
    const noted = await api.call('PATCH', `/v1/services/${created.body.id}`, 'manager', {
      price: { amount_minor: 9000, currency: 'CAD' },
      price_note: null,
    });
    expect(noted.body).toMatchObject({ price: { amount_minor: 9000, currency: 'CAD' }, price_note: null });
    const negative = await api.call('POST', '/v1/services', 'manager', {
      name: 'Refund',
      duration_minutes: 10,
      price: { amount_minor: -1, currency: 'CAD' },
      booking: 'book',
    });
    expect(negative.status).toBe(422);
  });

  it('pages in creation order, honours If-Match, deletes, and hides another organization', async () => {
    const ids: string[] = [];
    for (const name of ['A', 'B', 'C']) {
      h.clock.advance(1000);
      ids.push(
        (await api.call('POST', '/v1/services', 'manager', { name, duration_minutes: 30, booking: 'book' })).body.id,
      );
    }
    const first = await api.call('GET', '/v1/services?limit=2', 'manager');
    expect(first.body.items.map((s: { name: string }) => s.name)).toEqual(['A', 'B']);
    const second = await api.call('GET', `/v1/services?limit=2&cursor=${first.body.next_cursor}`, 'manager');
    expect(second.body.items.map((s: { name: string }) => s.name)).toEqual(['C']);
    expect(second.body.next_cursor).toBeNull();
    const got = await api.call('GET', `/v1/services/${ids[0]}`, 'manager');
    const stale = await api.call(
      'PATCH',
      `/v1/services/${ids[0]}`,
      'manager',
      { name: 'Z' },
      { 'if-match': '"stale"' },
    );
    expect(stale.status).toBe(412);
    const ok = await api.call(
      'PATCH',
      `/v1/services/${ids[0]}`,
      'manager',
      { name: 'Z' },
      { 'if-match': got.etag ?? '' },
    );
    expect(ok.status).toBe(200);
    expect((await api.call('GET', `/v1/services/${ids[0]}`, 'other')).status).toBe(404);
    expect((await api.call('DELETE', `/v1/services/${ids[0]}`, 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/services', 'other')).body.items).toEqual([]);
    expect(
      (await api.call('POST', '/v1/services', 'reader', { name: 'X', duration_minutes: 5, booking: 'book' })).status,
    ).toBe(403);
    expect((await api.call('DELETE', `/v1/services/${ids[0]}`, 'manager')).status).toBe(204);
    expect((await api.call('GET', `/v1/services/${ids[0]}`, 'manager')).status).toBe(404);
    expect((await api.call('GET', '/v1/services', 'manager')).body.items.map((s: { name: string }) => s.name)).toEqual([
      'B',
      'C',
    ]);
  });
});

describe('service events', () => {
  it('emits created, updated and deleted with the service as GET /v1/services/{id} answers it', async () => {
    const created = await api.call('POST', '/v1/services', 'manager', {
      name: 'Haircut',
      duration_minutes: 30,
      booking: 'book',
    });
    const id = created.body.id as string;
    const afterCreate = (await api.call('GET', `/v1/services/${id}`, 'manager')).body;
    await api.call('PATCH', `/v1/services/${id}`, 'manager', { booking: 'request' });
    const afterPatch = (await api.call('GET', `/v1/services/${id}`, 'manager')).body;
    expect((await api.call('DELETE', `/v1/services/${id}`, 'manager')).status).toBe(204);
    const events = await serviceEvents(ORG_A, id);
    expect(events.map((e) => e.type)).toEqual([
      'appointments.service.created.v1',
      'appointments.service.updated.v1',
      'appointments.service.deleted.v1',
    ]);
    expect(events.every((e) => e.aggregate_id === id)).toBe(true);
    expect(events[0]?.payload).toEqual({ service_id: id, service: afterCreate });
    expect(events[1]?.payload).toEqual({ service_id: id, service: afterPatch });
    expect(events[2]?.payload).toEqual({ service_id: id, service: afterPatch });
    expect(await serviceEvents(ORG_B, id)).toEqual([]);
  });
});
