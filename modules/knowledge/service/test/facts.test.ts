// The facts half of the KnowledgeService (getOrgHours, getServices, openingHours, findService,
// noteUnansweredQuestion) on the test database, and the facts endpoints through the API kit: paging,
// checks, If-Match and the isolation of one organization from another. The whole
// knowledgeServiceContract runs in search.test.ts.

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
import { FakeNotifications } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { applyCallDeleted, applyServiceEvent, consumers, SERVICE_EVENTS } from '../src/consumers.ts';
import { kdb, withKnowledge, withKnowledgePlatform } from '../src/db.ts';
import { checkedClosure, checkedService, checkedWeekly, FactStore } from '../src/facts.ts';
import { routes } from '../src/routes.ts';
import { createKnowledgeService } from '../src/service.ts';
import { eventOf, setTimezone } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_facts_a';
const ORG_B = 'org_facts_b';

beforeAll(async () => {
  await database.seedOrg(ORG_A, { timezone: 'America/Toronto' });
  await database.seedOrg(ORG_B, { timezone: 'Asia/Tokyo' });
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    await kdb(tx).deleteFrom('knowledge.facts').execute();
    await kdb(tx).deleteFrom('knowledge.unanswered_questions').execute();
  });
});

class Clock {
  at = new Date('2026-12-04T15:07:42Z');
  readonly now = (): Date => new Date(this.at.getTime());
}

/** Sets an organization's time zone, weekly hours and closures, as the facts endpoints would store them. */
async function setHours(orgId: OrgId, hours: OrgOpeningHours, clock: Clock): Promise<void> {
  await setTimezone(database.db, orgId, hours.timeZone);
  const store = new FactStore({ now: clock.now });
  await withKnowledge(database.db, orgId, async (tx) => {
    await kdb(tx).deleteFrom('knowledge.facts').where('kind', 'in', ['hours', 'closure']).execute();
    await store.putHours(tx, hours.weekly);
    for (const closure of hours.closures) await store.create(tx, 'closure', checkedClosure(closure));
  });
}

async function addServices(orgId: OrgId, services: Array<Omit<OfferedService, 'id'>>, clock: Clock) {
  const store = new FactStore({ now: clock.now });
  return withKnowledge(database.db, orgId, async (tx) => {
    const added: string[] = [];
    for (const service of services) added.push((await store.create(tx, 'service', checkedService(service))).id);
    return added;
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
    const hours = await withKnowledge(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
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
      return (await withKnowledge(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}))).open_now;
    };
    expect(await openAt('2026-12-04T13:59:59Z')).toBe(false);
    expect(await openAt('2026-12-04T14:00:00Z')).toBe(true);
    expect(await openAt('2026-12-04T21:59:59Z')).toBe(true);
    expect(await openAt('2026-12-04T22:00:00Z')).toBe(false);
    expect(await openAt('2026-12-07T15:00:00Z')).toBe(false);
    clock.at = new Date('2026-12-04T15:00:00Z');
    const hours = await withKnowledge(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
    expect(hours.weekly.map((interval) => interval.day)).toEqual(['mon', 'fri']);
    expect(hours.closures).toEqual([{ start_date: '2026-12-07', end_date: '2026-12-07', note: 'Training' }]);
  });

  for (const clockChange of CLOCK_CHANGE_OPENING_CASES) {
    it(`open_now on a day the ${clockChange.what}`, async () => {
      const clock = new Clock();
      const service = createKnowledgeService({ now: clock.now });
      await setHours(ORG_A, clockChange.hours, clock);
      clock.at = new Date(clockChange.at);
      const hours = await withKnowledge(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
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
    const hours = await withKnowledge(database.db, ORG_A, (tx) => service.openingHours(tx));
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
    const listed = await withKnowledge(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}));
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
    await withKnowledge(database.db, ORG_A, async (tx) => {
      expect((await service.findService(tx, haircut ?? ''))?.name).toBe('Haircut');
      expect((await service.findService(tx, '  HAIRCUT '))?.id).toBe(haircut);
      expect((await service.findService(tx, consultation ?? ''))?.priceNote).toBe('free');
      expect(await service.findService(tx, 'Consultation')).toBeNull();
      expect(await service.findService(tx, 'Massage')).toBeNull();
    });
    await withKnowledge(database.db, ORG_B, async (tx) => {
      expect(await service.findService(tx, haircut ?? '')).toBeNull();
      expect(await service.getServices(tx, callIn(ORG_B), {})).toEqual({ services: [] });
    });
  });

  it('noteUnansweredQuestion keeps the question with its call, for its organization only, until the call is deleted', async () => {
    const clock = new Clock();
    const service = createKnowledgeService({ now: clock.now });
    await withKnowledge(database.db, ORG_A, (tx) =>
      service.noteUnansweredQuestion(tx, callIn(ORG_A, 'call_a1'), { question: 'Do you sell gift cards?' }),
    );
    await withKnowledge(database.db, ORG_B, (tx) =>
      service.noteUnansweredQuestion(tx, callIn(ORG_B, 'call_b1'), { question: 'Can I pay by cheque?' }),
    );
    const read = (orgId: OrgId) =>
      withKnowledge(database.db, orgId, (tx) =>
        kdb(tx)
          .selectFrom('knowledge.unanswered_questions')
          .select(['question', 'source_module', 'source_id'])
          .execute(),
      );
    expect(await read(ORG_A)).toEqual([
      { question: 'Do you sell gift cards?', source_module: 'calls', source_id: 'call_a1' },
    ]);
    expect(await read(ORG_B)).toEqual([
      { question: 'Can I pay by cheque?', source_module: 'calls', source_id: 'call_b1' },
    ]);
    // The calls module deletes the call and says so; the question goes with it, and only in its organization.
    const deleted = await withKnowledge(database.db, ORG_A, (tx) =>
      applyCallDeleted(tx, eventOf(ORG_A, 'calls.call.deleted.v1', 'call_a1', { call_id: 'call_a1' })),
    );
    expect(deleted).toBe(1);
    expect(await read(ORG_A)).toEqual([]);
    const elsewhere = await withKnowledge(database.db, ORG_B, (tx) =>
      applyCallDeleted(tx, eventOf(ORG_B, 'calls.call.deleted.v1', 'call_a1', { call_id: 'call_a1' })),
    );
    expect(elsewhere).toBe(0);
    expect(await read(ORG_B)).toHaveLength(1);
  });

  it('noteUnansweredQuestion says so in the outbox (knowledge.question.unanswered.v1)', async () => {
    const service = createKnowledgeService({ now: new Clock().now });
    await withKnowledge(database.db, ORG_A, (tx) =>
      service.noteUnansweredQuestion(tx, callIn(ORG_A, 'call_a2'), { question: 'Is there parking?' }),
    );
    const [question] = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.unanswered_questions').select(['id']).where('source_id', '=', 'call_a2').execute(),
    );
    const events = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.outbox')
        .select(['type', 'aggregate_type', 'aggregate_id', 'payload'])
        .where('type', '=', 'knowledge.question.unanswered.v1')
        .where('aggregate_id', '=', question?.id ?? '')
        .execute(),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      aggregate_type: 'question',
      aggregate_id: question?.id,
      payload: {
        question_id: question?.id,
        agent_id: 'agt_1',
        source_module: 'calls',
        source_id: 'call_a2',
        question: 'Is there parking?',
      },
    });
  });

  it('a call context for another organization than the transaction is refused (contracts Q24)', async () => {
    const service = createKnowledgeService({ now: new Clock().now });
    await expect(withKnowledge(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_B), {}))).rejects.toThrow(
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
      send: sendNothing(),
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
    const hours = await withKnowledge(database.db, ORG_A, (tx) => service.getOrgHours(tx, callIn(ORG_A), {}));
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

describe('/v1/closures and /v1/faqs', () => {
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
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .updateTable('knowledge.facts')
        .set({ payload: JSON.stringify({ broken: true }) })
        .where('id', '=', created.body.id)
        .execute(),
    );
    const afterBad = await call('GET', '/v1/closures?limit=1', 'manager');
    expect(afterBad.body.items).toEqual([]);
    expect(afterBad.body.next_cursor).not.toBeNull();
    const pastBad = await call('GET', `/v1/closures?limit=1&cursor=${afterBad.body.next_cursor}`, 'manager');
    expect(pastBad.body.items[0].reason).toBeNull();
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .updateTable('knowledge.facts')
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

  it('If-Match compares against the FAQ as it is once a change in progress commits (review item 32)', async () => {
    const created = await call('POST', '/v1/faqs', 'manager', { question: 'Parking?', answer: 'Behind the building.' });
    const id = created.body.id as string;
    const got = await call('GET', `/v1/faqs/${id}`, 'manager');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Another change holds the row: its answer changed, not yet committed.
    let held: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const other = withKnowledge(database.db, ORG_A, async (tx) => {
      await new FactStore({ now: () => NOW }).update(tx, 'faq', id, { question: 'Parking?', answer: 'Out front.' });
      held();
      await gate;
    });
    await holding;
    const waiting = async () =>
      database.owner.transaction().execute(async (trx) => {
        const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_locks where not granted`.execute(
          trx,
        );
        return rows[0]?.n ?? 0;
      });
    const ours = call('PATCH', `/v1/faqs/${id}`, 'manager', { answer: 'Mine.' }, { 'if-match': got.etag ?? '' });
    // Ours waits for the row before it compares.
    for (let i = 0; i < 200 && (await waiting()) === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await waiting()).toBeGreaterThan(0);
    release();
    await other;
    expect((await ours).status).toBe(412);
    expect((await call('GET', `/v1/faqs/${id}`, 'manager')).body).toMatchObject({ answer: 'Out front.' });
  });
});

// The service catalogue's copy (appointments.service.*.v1, src/consumers.ts) ---------------------------

describe('the service copy from appointments.service.*.v1', () => {
  type Sent = { name: string; data: unknown };
  let sent: Sent[] = [];
  const send: JobSender = async (definition, data) => {
    sent.push({ name: definition.name, data });
    return `job_${sent.length}`;
  };
  const warnings: string[] = [];
  const deps = {
    now: () => NOW,
    send,
    warn: (message: string) => {
      warnings.push(message);
    },
  };

  function serviceJson(id: string, fields: Record<string, unknown> = {}) {
    return {
      id,
      name: 'Haircut',
      description: null,
      duration_minutes: 45,
      price: null,
      price_note: null,
      booking: 'book',
      created_at: '2026-12-01T10:00:00.000Z',
      updated_at: '2026-12-01T10:00:00.000Z',
      ...fields,
    };
  }

  // Each event a version past the last, as the catalog's row versions go; `version` sends an older one.
  let lastVersion = 0;
  const apply = (orgId: OrgId, type: string, id: string, service: unknown, version = ++lastVersion) =>
    withKnowledge(database.db, orgId, (tx) =>
      applyServiceEvent(tx, eventOf(orgId, type, id, { service_id: id, service }, version), deps),
    );

  it('a created service is what getServices and findService show, searchable, with its embedding queued', async () => {
    sent = [];
    const created = await apply(ORG_A, 'appointments.service.created.v1', 'svc_cut', serviceJson('svc_cut'));
    expect(created).toBe('written');
    const service = createKnowledgeService({ now: () => NOW });
    const listed = await withKnowledge(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}));
    expect(listed.services).toEqual([
      {
        id: 'svc_cut',
        name: 'Haircut',
        description: null,
        duration_minutes: 45,
        price: null,
        price_note: null,
        booking: 'book',
      },
    ]);
    expect(await withKnowledge(database.db, ORG_A, (tx) => service.findService(tx, 'haircut'))).toMatchObject({
      id: 'svc_cut',
    });
    const fact = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.facts').select(['id', 'kind', 'created_at']).execute(),
    );
    expect(fact).toEqual([{ id: 'svc_cut', kind: 'service', created_at: new Date('2026-12-01T10:00:00.000Z') }]);
    const chunks = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.chunks').select(['fact_id', 'kind', 'text']).execute(),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ fact_id: 'svc_cut', kind: 'service' });
    expect(chunks[0]?.text).toContain('Haircut');
    expect(sent.length).toBeGreaterThan(0);
    // The other organization sees none of it.
    await withKnowledge(database.db, ORG_B, async (tx) => {
      expect(await service.getServices(tx, callIn(ORG_B), {})).toEqual({ services: [] });
    });
  });

  it('an updated service replaces the copy, price and price note included; a deleted one removes it', async () => {
    await apply(ORG_A, 'appointments.service.created.v1', 'svc_colour', serviceJson('svc_colour', { name: 'Colour' }));
    const updated = await apply(
      ORG_A,
      'appointments.service.updated.v1',
      'svc_colour',
      serviceJson('svc_colour', {
        name: 'Colour',
        duration_minutes: 90,
        price: { amount_minor: 9000, currency: 'CAD' },
        price_note: 'from $90',
        booking: 'request',
      }),
    );
    expect(updated).toBe('written');
    const service = createKnowledgeService({ now: () => NOW });
    const listed = await withKnowledge(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}));
    expect(listed.services).toEqual([
      {
        id: 'svc_colour',
        name: 'Colour',
        description: null,
        duration_minutes: 90,
        price: { amount_minor: 9000, currency: 'CAD' },
        price_note: 'from $90',
        booking: 'request',
      },
    ]);
    sent = [];
    expect(await apply(ORG_A, 'appointments.service.deleted.v1', 'svc_colour', null)).toBe('deleted');
    expect(
      (await withKnowledge(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}))).services,
    ).toEqual([]);
    const left = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.chunks').select('id').where('fact_id', '=', 'svc_colour').execute(),
    );
    expect(left).toEqual([]);
    // With no external index there is no removal to queue (outbox.test.ts covers the queue).
    // A second deletion finds nothing to do.
    expect(await apply(ORG_A, 'appointments.service.deleted.v1', 'svc_colour', null)).toBe('skipped');
  });

  it('an event older than one applied, or one after the deletion, changes nothing (review item 30)', async () => {
    const service = createKnowledgeService({ now: () => NOW });
    const names = async () =>
      (await withKnowledge(database.db, ORG_A, (tx) => service.getServices(tx, callIn(ORG_A), {}))).services.map(
        (s) => s.name,
      );
    await apply(ORG_A, 'appointments.service.created.v1', 'svc_late', serviceJson('svc_late', { name: 'First' }), 10);
    await apply(ORG_A, 'appointments.service.updated.v1', 'svc_late', serviceJson('svc_late', { name: 'Third' }), 12);
    // Version 11 arrives last: the copy keeps version 12.
    expect(
      await apply(
        ORG_A,
        'appointments.service.updated.v1',
        'svc_late',
        serviceJson('svc_late', { name: 'Second' }),
        11,
      ),
    ).toBe('skipped');
    expect(await names()).toEqual(['Third']);
    expect(await apply(ORG_A, 'appointments.service.deleted.v1', 'svc_late', null, 13)).toBe('deleted');
    // An update from before the deletion, arriving after it, doesn't bring the service back.
    expect(
      await apply(ORG_A, 'appointments.service.updated.v1', 'svc_late', serviceJson('svc_late', { name: 'Third' }), 12),
    ).toBe('skipped');
    expect(await names()).toEqual([]);
  });

  it('an organization deleted takes no event, so a late one brings back nothing its purge removed (review item 30)', async () => {
    const DELETED = 'org_knowledge_deleted' as OrgId;
    await database.owner.transaction().execute(async (trx) => {
      await sql`insert into core.orgs (id, name, timezone, locale, kit_status)
        values (${DELETED}, 'Gone', 'America/Toronto', 'en-CA', 'deleted')
        on conflict (id) do update set kit_status = 'deleted'`.execute(trx);
    });
    expect(await apply(DELETED, 'appointments.service.created.v1', 'svc_gone', serviceJson('svc_gone'))).toBe(
      'skipped',
    );
    const facts = await withKnowledge(database.db, DELETED, (tx) =>
      kdb(tx).selectFrom('knowledge.facts').select('id').execute(),
    );
    expect(facts).toEqual([]);
  });

  it('a service the catalog or the tools refuse, or whose ID another fact holds, is logged and left as it was', async () => {
    warnings.length = 0;
    expect(await apply(ORG_A, 'appointments.service.created.v1', 'svc_bad', { id: 'svc_bad' })).toBe('skipped');
    expect(await apply(ORG_A, 'appointments.service.created.v1', 'svc_x', serviceJson('svc_other'))).toBe('skipped');
    const faq = await withKnowledge(database.db, ORG_A, (tx) =>
      new FactStore({ now: () => NOW }).create(tx, 'faq', { question: 'Parking?', answer: 'Behind.' }),
    );
    expect(await apply(ORG_A, 'appointments.service.created.v1', faq.id, serviceJson(faq.id))).toBe('skipped');
    expect(warnings).toEqual([
      'knowledge.service_event_unreadable',
      'knowledge.service_event_unreadable',
      'knowledge.service_id_taken',
    ]);
    const kinds = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.facts').select('kind').execute(),
    );
    expect(kinds).toEqual([{ kind: 'faq' }]);
  });

  it('the consumers module registers the three service events and the call deletion', () => {
    const patterns = consumers.flatMap((consumer) => [...consumer.patterns]);
    expect(patterns).toEqual([...SERVICE_EVENTS, 'calls.call.deleted.v1']);
    expect(consumers.every((consumer) => consumer.module === 'knowledge')).toBe(true);
  });
});

describe('knowledge.facts constraints', () => {
  it('an organization has at most one hours fact', async () => {
    const store = new FactStore({ now: () => NOW });
    await withKnowledge(database.db, ORG_A, (tx) => store.putHours(tx, []));
    await expect(
      withKnowledge(database.db, ORG_A, (tx) =>
        kdb(tx)
          .insertInto('knowledge.facts')
          .values({ id: 'fact_hours_2', org_id: ORG_A, kind: 'hours', payload: JSON.stringify({ weekly: [] }) })
          .execute(),
      ),
    ).rejects.toThrow();
  });
});
