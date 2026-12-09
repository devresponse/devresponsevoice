// The facts half of the KnowledgeService (getOrgHours, getServices, openingHours, findService,
// noteUnansweredQuestion) on the test database, and the facts endpoints through the API kit: paging,
// checks, If-Match and the isolation of one organization from another. The whole
// knowledgeServiceContract runs once search is built (README.md, "Tests").

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type {
  CallContext,
  KitCaller,
  OfferedService,
  OrgId,
  OrgOpeningHours,
  VoicePermission,
} from '@devresponse/voice-contracts';
import { FakeAdapterLookup } from '@devresponse/voice-contracts/fakes';
import { CLOCK_CHANGE_OPENING_CASES } from '@devresponse/voice-contracts/suites';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications, orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { checkedClosure, checkedService, checkedWeekly, FactStore } from '../src/facts.ts';
import { routes } from '../src/routes.ts';
import { createKnowledgeService } from '../src/service.ts';
import type { KnowledgeDatabase } from '../src/tables.ts';

const database = useTestDatabase();
const ORG_A = 'org_facts_a';
const ORG_B = 'org_facts_b';

beforeAll(async () => {
  await database.seedOrg(ORG_A, { timezone: 'America/Toronto' });
  await database.seedOrg(ORG_B, { timezone: 'Asia/Tokyo' });
});

afterEach(async () => {
  await withPlatform(database.db, async (tx) => {
    await platformDb<KnowledgeDatabase>(tx).deleteFrom('org_facts').execute();
    await platformDb<KnowledgeDatabase>(tx).deleteFrom('kb_unanswered_questions').execute();
    await platformDb(tx).deleteFrom('calls').execute();
  });
});

class Clock {
  at = new Date('2026-12-04T15:07:42Z');
  readonly now = (): Date => new Date(this.at.getTime());
}

/** Sets an organization's time zone, weekly hours and closures, as the facts endpoints would store them. */
async function setHours(orgId: OrgId, hours: OrgOpeningHours, clock: Clock): Promise<void> {
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ timezone: hours.timeZone }).where('id', '=', orgId).execute(),
  );
  const store = new FactStore({ now: clock.now });
  await withOrg(database.db, orgId, async (tx) => {
    await orgDb<KnowledgeDatabase>(tx).deleteFrom('org_facts').where('kind', 'in', ['hours', 'closure']).execute();
    await store.putHours(tx, hours.weekly);
    for (const closure of hours.closures) await store.create(tx, 'closure', checkedClosure(closure));
  });
}

async function addServices(orgId: OrgId, services: Array<Omit<OfferedService, 'id'>>, clock: Clock) {
  const store = new FactStore({ now: clock.now });
  return withOrg(database.db, orgId, async (tx) => {
    const added: string[] = [];
    for (const service of services) added.push((await store.create(tx, 'service', checkedService(service))).id);
    return added;
  });
}

/** Makes the call exist for its organization, with an agent, as call setup would (8 `calls`). */
async function startCall(orgId: OrgId, callId: string): Promise<void> {
  await withOrg(database.db, orgId, async (tx) => {
    const db = orgDb(tx);
    await db
      .insertInto('agents')
      .values({ id: `agt_${orgId}`, org_id: orgId, name: 'Front desk' })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
    await db
      .insertInto('calls')
      .values({
        id: callId,
        org_id: orgId,
        agent_id: `agt_${orgId}`,
        direction: 'inbound',
        to_number: '+15145550199',
        engine: 'gpt-live',
        status: 'in_progress',
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
  });
}

function callIn(orgId: OrgId, callId = `call_${orgId}`): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'inbound', taskId: null, phone: null, keypad: true };
}

const HAIRCUT: Omit<OfferedService, 'id'> = {
  name: 'Haircut',
  description: 'A wash, cut and style.',
  durationMinutes: 45,
  price: { amountMinor: 4000, currency: 'CAD' },
  priceNote: null,
  booking: 'book',
};

describe('KnowledgeService: facts', () => {
  it('getOrgHours reads the time zone from the organization and is never open without hours (contracts Q121)', async () => {
    const clock = new Clock();
    const service = createKnowledgeService({ now: clock.now });
    const hours = await withOrg(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
    expect(hours).toEqual({
      time_zone: 'America/Toronto',
      today: '2026-12-04',
      today_weekday: 'fri',
      now: '10:07',
      open_now: false,
      weekly: [],
      closures: [],
    });
  });

  it('open_now runs from opens up to, not including, closes, and a closure closes the whole day (contracts Q153)', async () => {
    const clock = new Clock();
    const service = createKnowledgeService({ now: clock.now });
    await setHours(
      ORG_A,
      {
        timeZone: 'America/Toronto',
        weekly: [
          { day: 'fri', opens: '09:00', closes: '17:00' },
          { day: 'mon', opens: '09:00', closes: '17:00' },
        ],
        closures: [{ startDate: '2026-12-07', endDate: '2026-12-07', note: 'Training' }],
      },
      clock,
    );
    const openAt = async (iso: string): Promise<boolean> => {
      clock.at = new Date(iso);
      return (await withOrg(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}))).open_now;
    };
    expect(await openAt('2026-12-04T13:59:59Z')).toBe(false);
    expect(await openAt('2026-12-04T14:00:00Z')).toBe(true);
    expect(await openAt('2026-12-04T21:59:59Z')).toBe(true);
    expect(await openAt('2026-12-04T22:00:00Z')).toBe(false);
    expect(await openAt('2026-12-07T15:00:00Z')).toBe(false);
    clock.at = new Date('2026-12-04T15:00:00Z');
    const hours = await withOrg(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
    expect(hours.weekly.map((interval) => interval.day)).toEqual(['mon', 'fri']);
    expect(hours.closures).toEqual([{ start_date: '2026-12-07', end_date: '2026-12-07', note: 'Training' }]);
  });

  for (const clockChange of CLOCK_CHANGE_OPENING_CASES) {
    it(`open_now on a day the ${clockChange.what}`, async () => {
      const clock = new Clock();
      const service = createKnowledgeService({ now: clock.now });
      await setHours(ORG_A, clockChange.hours, clock);
      clock.at = new Date(clockChange.at);
      const hours = await withOrg(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
      expect([hours.today_weekday, hours.open_now]).toEqual(['sun', clockChange.open]);
      await setHours(ORG_A, { timeZone: 'America/Toronto', weekly: [], closures: [] }, clock);
    });
  }

  it("openingHours leaves out closures that ended before the organization's today, nearest first", async () => {
    const clock = new Clock();
    clock.at = new Date('2026-12-05T03:30:00Z'); // Friday 22:30 in Toronto
    const service = createKnowledgeService({ now: clock.now });
    await setHours(
      ORG_A,
      {
        timeZone: 'America/Toronto',
        weekly: [],
        closures: [
          { startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' },
          { startDate: '2026-12-03', endDate: '2026-12-03', note: null },
          { startDate: '2026-12-04', endDate: '2026-12-04', note: 'Inventory' },
        ],
      },
      clock,
    );
    const hours = await withOrg(database.db, ORG_A, (tx) => service.openingHours(tx));
    expect(hours).toEqual({
      timeZone: 'America/Toronto',
      weekly: [],
      closures: [
        { startDate: '2026-12-04', endDate: '2026-12-04', note: 'Inventory' },
        { startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' },
      ],
    });
  });

  it('getServices lists services in the order added; findService finds by ID or by a name only one service has', async () => {
    const clock = new Clock();
    const service = createKnowledgeService({ now: clock.now });
    const [haircut, consultation] = await addServices(
      ORG_A,
      [
        HAIRCUT,
        { ...HAIRCUT, name: 'Consultation', price: null, priceNote: 'free', durationMinutes: null, booking: 'request' },
        { ...HAIRCUT, name: 'consultation ', booking: 'none' },
      ],
      clock,
    );
    const listed = await withOrg(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}));
    expect(listed.services.map((s) => s.name)).toEqual(['Haircut', 'Consultation', 'consultation ']);
    expect(listed.services[0]).toEqual({
      id: haircut,
      name: 'Haircut',
      description: 'A wash, cut and style.',
      duration_minutes: 45,
      price: { amount_minor: 4000, currency: 'CAD' },
      price_note: null,
      booking: 'book',
    });
    expect(haircut?.startsWith('svc_')).toBe(true);
    await withOrg(database.db, ORG_A, async (tx) => {
      expect((await service.findService(tx, haircut ?? ''))?.name).toBe('Haircut');
      expect((await service.findService(tx, '  HAIRCUT '))?.id).toBe(haircut);
      expect((await service.findService(tx, consultation ?? ''))?.priceNote).toBe('free');
      expect(await service.findService(tx, 'Consultation')).toBeNull();
      expect(await service.findService(tx, 'Massage')).toBeNull();
    });
    await withOrg(database.db, ORG_B, async (tx) => {
      expect(await service.findService(tx, haircut ?? '')).toBeNull();
      expect(await service.getServices(tx, callIn(ORG_B), {})).toEqual({ services: [] });
    });
  });

  it('noteUnansweredQuestion keeps the question with its call, for its organization only, until the call is deleted', async () => {
    const clock = new Clock();
    const service = createKnowledgeService({ now: clock.now });
    await startCall(ORG_A, 'call_a1');
    await startCall(ORG_B, 'call_b1');
    await withOrg(database.db, ORG_A, (tx) =>
      service.noteUnansweredQuestion(tx, callIn(ORG_A, 'call_a1'), { question: 'Do you sell gift cards?' }),
    );
    await withOrg(database.db, ORG_B, (tx) =>
      service.noteUnansweredQuestion(tx, callIn(ORG_B, 'call_b1'), { question: 'Can I pay by cheque?' }),
    );
    const read = (orgId: OrgId) =>
      withOrg(database.db, orgId, (tx) =>
        orgDb<KnowledgeDatabase>(tx).selectFrom('kb_unanswered_questions').select(['question', 'call_id']).execute(),
      );
    expect(await read(ORG_A)).toEqual([{ question: 'Do you sell gift cards?', call_id: 'call_a1' }]);
    expect(await read(ORG_B)).toEqual([{ question: 'Can I pay by cheque?', call_id: 'call_b1' }]);
    // A question can't name another organization's call.
    await expect(
      withOrg(database.db, ORG_B, (tx) =>
        service.noteUnansweredQuestion(tx, callIn(ORG_B, 'call_a1'), { question: 'Whose call is this?' }),
      ),
    ).rejects.toThrow();
    await withOrg(database.db, ORG_A, (tx) => orgDb(tx).deleteFrom('calls').where('id', '=', 'call_a1').execute());
    expect(await read(ORG_A)).toEqual([]);
  });

  it('a call context for another organization than the transaction is refused (contracts Q24)', async () => {
    const service = createKnowledgeService({ now: new Clock().now });
    await expect(withOrg(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_B), {}))).rejects.toThrow(
      TypeError,
    );
  });

  it('facts are checked as the tools show them', () => {
    expect(() => checkedWeekly([{ day: 'mon', opens: '17:00', closes: '09:00' }])).toThrow();
    expect(() => checkedClosure({ startDate: '2026-12-05', endDate: '2026-12-04', note: null })).toThrow();
    expect(() => checkedService({ ...HAIRCUT, price: { amountMinor: -1, currency: 'CAD' } })).toThrow();
    expect(checkedWeekly([{ day: 'fri', opens: '18:00', closes: '24:00' }]).weekly).toHaveLength(1);
  });
});

// The facts endpoints ------------------------------------------------------------------------------

const NOW = new Date('2026-12-09T09:00:00Z');

function caller(permissions: VoicePermission[], orgId: OrgId): KitCaller {
  return {
    userId: 'usr_1',
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  manager: caller(['voice.agents.manage', 'voice.calls.read'], ORG_A),
  other: caller(['voice.agents.manage'], ORG_B),
  reader: caller(['voice.calls.read'], ORG_A),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

function testServices(): Services {
  return {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: {
      send: async () => null,
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: () => NOW,
    logger: createLogger({ write: () => {} }),
    domains: {},
  };
}

let keys = 0;
async function call(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  keys += 1;
  const { app } = createApiApp({
    verifier,
    routers: [routes],
    logger: createLogger({ write: () => {} }),
    now: () => NOW,
    services: testServices(),
  });
  const res = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `facts-key-${keys}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  const json: any = text === '' ? null : JSON.parse(text);
  return { status: res.status, body: json, etag: res.headers.get('etag') };
}

describe('/v1/hours', () => {
  it('reads 00:00 as midnight at the end of the day, and answers it the same way', async () => {
    const periods = [
      { day: 'fri', opens: '18:00', closes: '00:00' },
      { day: 'sat', opens: '00:00', closes: '00:00' },
    ];
    const put = await call('PUT', '/v1/hours', 'manager', { periods });
    expect(put.status).toBe(200);
    expect(put.body.periods).toEqual(periods);
    const service = createKnowledgeService({ now: () => NOW });
    const hours = await withOrg(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
    expect(JSON.stringify(hours)).toContain('24:00');
    const backwards = await call('PUT', '/v1/hours', 'manager', {
      periods: [{ day: 'mon', opens: '09:00', closes: '08:00' }],
    });
    expect(backwards.status).toBe(422);
  });

  it('starts empty, is replaced whole by PUT, and refuses an interval that closes before it opens', async () => {
    const empty = await call('GET', '/v1/hours', 'manager');
    expect(empty.status).toBe(200);
    expect(empty.body.periods).toEqual([]);
    const periods = [
      { day: 'mon', opens: '09:00', closes: '12:00' },
      { day: 'mon', opens: '13:00', closes: '17:00' },
    ];
    const put = await call('PUT', '/v1/hours', 'manager', { periods });
    expect(put.status).toBe(200);
    expect(put.body.periods).toEqual(periods);
    expect((await call('GET', '/v1/hours', 'manager')).body.periods).toEqual(periods);
    const bad = await call('PUT', '/v1/hours', 'manager', {
      periods: [{ day: 'tue', opens: '17:00', closes: '09:00' }],
    });
    expect(bad.status).toBe(422);
    expect(bad.body.errors[0].pointer).toBe('/body/periods/0/closes');
    expect((await call('GET', '/v1/hours', 'other')).body.periods).toEqual([]);
  });

  it('PUT with a stale If-Match is refused with 412', async () => {
    const first = await call('GET', '/v1/hours', 'manager');
    await call('PUT', '/v1/hours', 'manager', { periods: [{ day: 'wed', opens: '09:00', closes: '10:00' }] });
    const stale = await call('PUT', '/v1/hours', 'manager', { periods: [] }, { 'if-match': first.etag ?? '' });
    expect(stale.status).toBe(412);
  });

  it('a caller without voice.agents.manage may neither read nor change the hours (contracts permissions, facts)', async () => {
    expect((await call('GET', '/v1/hours', 'reader')).status).toBe(403);
    expect((await call('PUT', '/v1/hours', 'reader', { periods: [] })).status).toBe(403);
  });
});

describe('/v1/closures, /v1/services and /v1/faqs', () => {
  it('creates, reads, pages, changes and removes closures, each organization only its own', async () => {
    const created = await call('POST', '/v1/closures', 'manager', {
      starts_on: '2026-12-24',
      ends_on: '2026-12-26',
      reason: 'Christmas',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ starts_on: '2026-12-24', ends_on: '2026-12-26', reason: 'Christmas' });
    await call('POST', '/v1/closures', 'manager', { starts_on: '2026-12-31', ends_on: '2027-01-01' });
    const first = await call('GET', '/v1/closures?limit=1', 'manager');
    expect(first.body.items).toHaveLength(1);
    expect(first.body.items[0].id).toBe(created.body.id);
    const second = await call('GET', `/v1/closures?limit=1&cursor=${first.body.next_cursor}`, 'manager');
    expect(second.body.items[0].reason).toBeNull();
    expect(second.body.next_cursor).toBeNull();
    // A stored row that fails its check is left out, and never hides the page after it.
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx)
        .updateTable('org_facts')
        .set({ payload: JSON.stringify({ broken: true }) })
        .where('id', '=', created.body.id)
        .execute(),
    );
    const afterBad = await call('GET', '/v1/closures?limit=1', 'manager');
    expect(afterBad.body.items).toEqual([]);
    expect(afterBad.body.next_cursor).not.toBeNull();
    const pastBad = await call('GET', `/v1/closures?limit=1&cursor=${afterBad.body.next_cursor}`, 'manager');
    expect(pastBad.body.items[0].reason).toBeNull();
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx)
        .updateTable('org_facts')
        .set({ payload: JSON.stringify({ startDate: '2026-12-24', endDate: '2026-12-26', note: 'Christmas' }) })
        .where('id', '=', created.body.id)
        .execute(),
    );
    expect((await call('GET', `/v1/closures/${created.body.id}`, 'other')).status).toBe(404);
    const backwards = await call('PATCH', `/v1/closures/${created.body.id}`, 'manager', { ends_on: '2026-12-01' });
    expect(backwards.status).toBe(422);
    expect(backwards.body.errors[0].pointer).toBe('/body/ends_on');
    const patched = await call('PATCH', `/v1/closures/${created.body.id}`, 'manager', { reason: null });
    expect(patched.body).toMatchObject({ reason: null, starts_on: '2026-12-24' });
    expect((await call('DELETE', `/v1/closures/${created.body.id}`, 'other')).status).toBe(404);
    expect((await call('DELETE', `/v1/closures/${created.body.id}`, 'manager')).status).toBe(204);
    expect((await call('GET', `/v1/closures/${created.body.id}`, 'manager')).status).toBe(404);
  });

  it('a service made through the API is what getServices shows, with no single price', async () => {
    const created = await call('POST', '/v1/services', 'manager', {
      name: 'Haircut',
      duration_minutes: 45,
      booking: 'book',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Haircut', description: null, duration_minutes: 45, booking: 'book' });
    expect(created.body.id.startsWith('svc_')).toBe(true);
    const service = createKnowledgeService({ now: () => NOW });
    const listed = await withOrg(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}));
    expect(listed.services).toEqual([
      {
        id: created.body.id,
        name: 'Haircut',
        description: null,
        duration_minutes: 45,
        price: null,
        price_note: null,
        booking: 'book',
      },
    ]);
    const patched = await call('PATCH', `/v1/services/${created.body.id}`, 'manager', { booking: 'request' });
    expect(patched.body.booking).toBe('request');
  });

  it('takes a price and a price note on create and patch, and getServices gives them', async () => {
    const created = await call('POST', '/v1/services', 'manager', {
      name: 'Colour',
      duration_minutes: 90,
      price: { amount_minor: 8500, currency: 'CAD' },
      price_note: 'from $85',
      booking: 'book',
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ price: { amount_minor: 8500, currency: 'CAD' }, price_note: 'from $85' });
    const cleared = await call('PATCH', `/v1/services/${created.body.id}`, 'manager', { price: null });
    expect(cleared.body).toMatchObject({ price: null, price_note: 'from $85' });
    const noted = await call('PATCH', `/v1/services/${created.body.id}`, 'manager', {
      price: { amount_minor: 9000, currency: 'CAD' },
      price_note: null,
    });
    expect(noted.body).toMatchObject({ price: { amount_minor: 9000, currency: 'CAD' }, price_note: null });
    const service = createKnowledgeService({ now: () => NOW });
    const listed = await withOrg(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}));
    expect(listed.services[0]).toMatchObject({ price: { amount_minor: 9000, currency: 'CAD' }, price_note: null });
    const negative = await call('POST', '/v1/services', 'manager', {
      name: 'Refund',
      duration_minutes: 10,
      price: { amount_minor: -1, currency: 'CAD' },
      booking: 'book',
    });
    expect(negative.status).toBe(422);
  });

  it('a stale If-Match on a FAQ change is refused with 412; a current one goes ahead', async () => {
    const created = await call('POST', '/v1/faqs', 'manager', { question: 'Parking?', answer: 'Behind the building.' });
    const got = await call('GET', `/v1/faqs/${created.body.id}`, 'manager');
    expect(got.body).toMatchObject({ question: 'Parking?', answer: 'Behind the building.' });
    const ok = await call(
      'PATCH',
      `/v1/faqs/${created.body.id}`,
      'manager',
      { answer: 'Free, behind.' },
      {
        'if-match': got.etag ?? '',
      },
    );
    expect(ok.status).toBe(200);
    const stale = await call('DELETE', `/v1/faqs/${created.body.id}`, 'manager', undefined, {
      'if-match': got.etag ?? '',
    });
    expect(stale.status).toBe(412);
    expect((await call('GET', '/v1/faqs', 'other')).body.items).toEqual([]);
  });
});
