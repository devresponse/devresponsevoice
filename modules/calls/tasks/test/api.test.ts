// `/v1/call-tasks` (10.4 "Call tasks"): making a task, the 422 not_callable with mayCall's reason,
// the staff's view of held callbacks (status filter, newest first, paging), one task, cancel, acting
// as the organization (contracts Q242) and another organization's tasks (12).

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { E164, KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications, withOrg } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { routes } from '../src/routes.ts';
import { clearTasks, DbContacts, type Harness, harness, seedOrgs, taskDriver } from './helpers.ts';

const database = useTestDatabase();

const ORG = 'org_tasks_api_a';
const OTHER = 'org_tasks_api_b';
const OPERATOR = 'org_devresponse';
// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const JANE: E164 = '+15145550151';
const JOHN: E164 = '+15145550152';
const MINUTE_MS = 60_000;

let h: Harness;
let keys = 0;
let call: (
  method: string,
  path: string,
  token: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<{
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  body: any;
}>;

function caller(permissions: VoicePermission[], orgId: OrgId, now: Date): KitCaller {
  return {
    userId: orgId === OPERATOR ? 'usr_staff' : `usr_${orgId}`,
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 600_000),
  };
}

beforeEach(async () => {
  await seedOrgs(database, ORG, OTHER);
  await clearTasks(database);
  h = harness();
  const now = h.clock.now();
  const services: Services = {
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
    now: h.clock.now,
    logger: createLogger({ write: () => {} }),
    domains: {
      // On Pro: outbound calls are in the paid tiers only.
      limits: new FakeBillingLimits({ now: h.clock.now, unseeded: { state: 'active' } }),
      tasks: h.service,
      events: h.events,
      contacts: new DbContacts() as unknown as NonNullable<Services['domains']['contacts']>,
    },
  };
  const callers: Record<string, KitCaller> = {
    owner: caller(['voice.outbound.manage'], ORG, now),
    reader: caller(['voice.calls.read'], ORG, now),
    other: caller(['voice.outbound.manage'], OTHER, now),
    operator: caller(['voice.ops.manage', 'voice.ops.read'], OPERATOR, now),
  };
  const verifier: KitTokenVerifier = {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new Error('unknown test token');
      return found;
    },
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger: services.logger, now: h.clock.now, services });
  call = async (method, path, token, body, headers = {}) => {
    keys += 1;
    const res = await app.request(
      new Request(`http://voice.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(method === 'POST' ? { 'idempotency-key': `tasks-key-${keys}` } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  };
});

async function contact(phone: E164, orgId: OrgId = ORG): Promise<string> {
  return taskDriver(database, h).seedContact(orgId, { phone, name: 'Jane Doe' });
}

/** A callback asked for on a call, held for the staff (outbound is off). */
async function heldCallback(phone: E164 = JANE, orgId: OrgId = ORG): Promise<string> {
  h.mayCall.set(orgId, phone, { allow: false, reason: 'outbound_disabled', nextAttemptAt: null });
  const message = h.subjects.addMessage(orgId, { callbackNumber: phone, callback: 'not_requested' });
  const made = await withOrg(database.db, orgId, (tx) =>
    h.service.createCallback(tx, { messageId: message, phone, name: 'Jane Doe', goal: 'Call back about the order.' }),
  );
  h.clock.advance(MINUTE_MS);
  return made.task.id;
}

describe('POST /v1/call-tasks', () => {
  it('makes a scheduled task and answers it as the API does', async () => {
    const jane = await contact(JANE);
    const notBefore = new Date(h.clock.now().getTime() + 60 * MINUTE_MS).toISOString();
    const res = await call('POST', '/v1/call-tasks', 'owner', {
      contact_id: jane,
      purpose: 'follow_up',
      goal: 'Tell them the order is ready.',
      not_before: notBefore,
      allow_transfer: true,
    });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: res.body.id,
      contact_id: jane,
      phone: JANE,
      purpose: 'follow_up',
      goal: 'Tell them the order is ready.',
      subject: null,
      campaign_id: null,
      status: 'scheduled',
      not_before: notBefore,
      not_after: null,
      allow_transfer: true,
      attempts: 0,
      next_attempt_at: notBefore,
      last_reason: null,
      outcome: null,
      created_at: h.clock.now().toISOString(),
      updated_at: h.clock.now().toISOString(),
    });
    expect((await call('GET', `/v1/call-tasks/${res.body.id}`, 'owner')).body).toEqual(res.body);
  });

  it("answers 422 not_callable with mayCall's standing reason, and makes nothing (10.4)", async () => {
    const jane = await contact(JANE);
    h.mayCall.set(ORG, JANE, { allow: false, reason: 'outbound_disabled', nextAttemptAt: null });
    const res = await call('POST', '/v1/call-tasks', 'owner', { contact_id: jane, purpose: 'follow_up', goal: 'Hi.' });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'not_callable', reason: 'outbound_disabled' });
    expect((await call('GET', '/v1/call-tasks', 'owner')).body.items).toEqual([]);
  });

  it("refuses another organization's contact (404) and a bad window (422)", async () => {
    const theirs = await contact(JANE, OTHER);
    expect(
      (await call('POST', '/v1/call-tasks', 'owner', { contact_id: theirs, purpose: 'follow_up', goal: 'Hi.' })).status,
    ).toBe(404);
    const jane = await contact(JANE);
    const past = new Date(h.clock.now().getTime() - MINUTE_MS).toISOString();
    const res = await call('POST', '/v1/call-tasks', 'owner', {
      contact_id: jane,
      purpose: 'follow_up',
      goal: 'Hi.',
      not_after: past,
    });
    expect([res.status, res.body.code]).toEqual([422, 'invalid_input']);
  });

  it('needs voice.outbound.manage, and is refused acting as the organization (contracts Q242)', async () => {
    const jane = await contact(JANE);
    const body = { contact_id: jane, purpose: 'follow_up', goal: 'Hi.' };
    expect((await call('POST', '/v1/call-tasks', 'reader', body)).status).toBe(403);
    expect((await call('POST', '/v1/call-tasks', 'operator', body, { 'dr-act-as': ORG })).status).toBe(403);
  });
});

describe('GET /v1/call-tasks', () => {
  it('lists held callbacks for the staff, newest first, with status and paging', async () => {
    const first = await heldCallback(JANE);
    const second = await heldCallback(JOHN);
    const jane = (await withOrg(database.db, ORG, (tx) => h.service.get(tx, first)))?.contactId ?? '';
    h.mayCall.set(ORG, JANE, { allow: true });
    const made = await call('POST', '/v1/call-tasks', 'owner', { contact_id: jane, purpose: 'follow_up', goal: 'Hi.' });
    expect(made.status).toBe(201);
    const all = await call('GET', '/v1/call-tasks', 'owner');
    expect(all.body.items.map((t: { id: string }) => t.id)).toEqual([made.body.id, second, first]);
    const held = await call('GET', '/v1/call-tasks?status=held', 'owner');
    expect(held.body.items.map((t: { id: string; status: string }) => [t.id, t.status])).toEqual([
      [second, 'held'],
      [first, 'held'],
    ]);
    const page1 = await call('GET', '/v1/call-tasks?status=held&limit=1', 'owner');
    expect(page1.body.items.map((t: { id: string }) => t.id)).toEqual([second]);
    const page2 = await call('GET', `/v1/call-tasks?status=held&limit=1&cursor=${page1.body.next_cursor}`, 'owner');
    expect([page2.body.items.map((t: { id: string }) => t.id), page2.body.next_cursor]).toEqual([[first], null]);
    expect((await call('GET', '/v1/call-tasks?cursor=bm90LWEtY3Vyc29y', 'owner')).status).toBe(422);
  });

  it('filters by campaign', async () => {
    await heldCallback(JANE);
    const res = await call('GET', '/v1/call-tasks?campaign_id=cmp_none', 'owner');
    expect([res.status, res.body.items]).toEqual([200, []]);
  });

  it('voice.calls.read lists and reads tasks, and may not cancel one (QUESTIONS.md Q5)', async () => {
    const id = await heldCallback(JANE);
    const list = await call('GET', '/v1/call-tasks?status=held', 'reader');
    expect([list.status, list.body.items.map((t: { id: string }) => t.id)]).toEqual([200, [id]]);
    const one = await call('GET', `/v1/call-tasks/${id}`, 'reader');
    expect([one.status, one.body.status]).toEqual([200, 'held']);
    expect((await call('POST', `/v1/call-tasks/${id}/cancel`, 'reader')).status).toBe(403);
    expect((await call('GET', `/v1/call-tasks/${id}`, 'owner')).body.status).toBe('held');
  });

  it('staff acting for the organization read its tasks', async () => {
    const id = await heldCallback(JANE);
    const res = await call('GET', '/v1/call-tasks', 'operator', undefined, { 'dr-act-as': ORG });
    expect([res.status, res.body.items.map((t: { id: string }) => t.id)]).toEqual([200, [id]]);
  });
});

describe('POST /v1/call-tasks/{id}/cancel', () => {
  it('closes a held callback; again answers it unchanged; a closed one is a 409', async () => {
    const id = await heldCallback(JANE);
    const res = await call('POST', `/v1/call-tasks/${id}/cancel`, 'owner');
    expect([res.status, res.body.status, res.body.next_attempt_at]).toEqual([200, 'cancelled', null]);
    expect((await call('POST', `/v1/call-tasks/${id}/cancel`, 'owner')).body.status).toBe('cancelled');
    expect((await call('GET', '/v1/call-tasks?status=held', 'owner')).body.items).toEqual([]);
    const done = await heldCallback(JOHN);
    await withOrg(database.db, ORG, async (tx) => {
      // A task in progress can't be cancelled: make one scheduled, claim it.
      const contactId = (await h.service.get(tx, done))?.contactId ?? '';
      h.mayCall.set(ORG, JOHN, { allow: true });
      const made = await h.service.create(tx, { contactId, purpose: 'follow_up', goal: 'Hi.' });
      if (!made.created) throw new Error('expected a task');
      await h.service.startAttempt(tx, made.task.id);
      return made.task.id;
    }).then(async (inProgress) => {
      const conflict = await call('POST', `/v1/call-tasks/${inProgress}/cancel`, 'owner');
      expect([conflict.status, conflict.body.code]).toEqual([409, 'conflict']);
    });
  });

  it('staff acting for the organization may cancel (contracts Q242)', async () => {
    const id = await heldCallback(JANE);
    const res = await call('POST', `/v1/call-tasks/${id}/cancel`, 'operator', undefined, { 'dr-act-as': ORG });
    expect([res.status, res.body.status]).toEqual([200, 'cancelled']);
  });
});

describe('tenant isolation (12; AGENTS.md)', () => {
  it("another organization can't read, list or cancel a task: 404 and an empty list", async () => {
    const id = await heldCallback(JANE);
    expect((await call('GET', `/v1/call-tasks/${id}`, 'other')).status).toBe(404);
    expect((await call('GET', '/v1/call-tasks', 'other')).body.items).toEqual([]);
    expect((await call('POST', `/v1/call-tasks/${id}/cancel`, 'other')).status).toBe(404);
    expect((await call('GET', `/v1/call-tasks/${id}`, 'owner')).body.status).toBe('held');
  });
});
