// The tier in front of a route (src/plan-gate.ts): the refusal, what it leaves open, and that a refusal
// isn't kept. What each tier has, through the real billing service: apps/server/test/tiers.test.ts.

import { FakeAdapterLookup, FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { FakeNotifications } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import { createRouter } from '../src/app.ts';
import { outbound } from '../src/catalog/index.ts';
import { defineRoute } from '../src/route.ts';
import type { Services } from '../src/services.ts';
import { caller, NOW, ORG, request, silentLogger, testApp } from './helpers.ts';

const database = useTestDatabase();
const CONTACT = { phone: '+14165550188', name: 'Sam' };

let limits: FakeBillingLimits;
let made: number;
let send: (method: string, path: string, body?: unknown, options?: { token?: string; key?: string }) => Promise<Answer>;
interface Answer {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  body: any;
}

beforeAll(async () => {
  await database.seedOrg(ORG);
});

beforeEach(() => {
  limits = new FakeBillingLimits({ now: () => NOW });
  made = 0;
  let keys = 0;
  const router = createRouter();
  router.openapi(outbound.createContact, (c) => {
    made += 1;
    return c.json({ id: `con_${made}` } as never, 201);
  });
  router.openapi(outbound.deleteContact, (c) => c.body(null, 204));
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
    now: () => NOW,
    logger: silentLogger,
    domains: { limits },
  };
  const { app } = testApp(
    {
      owner: caller(['voice.outbound.manage', 'voice.credentials.manage']),
      reader: caller(['voice.calls.read']),
      stranger: caller(['voice.outbound.manage'], { org: 'org_not_on_voice' }),
    },
    { routers: [router], services },
  );
  send = async (method, path, body, { token = 'owner', key } = {}) => {
    keys += 1;
    const headers: Record<string, string> = method === 'POST' ? { 'idempotency-key': key ?? `gate-key-${keys}` } : {};
    const res = await app.fetch(request(method, path, { token, headers, body }));
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  };
});

describe('a route whose feature the tier lacks', () => {
  it('answers plan_required with the feature and the lowest tier that has it, and runs nothing', async () => {
    const { status, body } = await send('POST', '/v1/contacts', CONTACT);
    expect(status).toBe(403);
    expect(body).toMatchObject({
      type: 'urn:devresponse:voice:problem:plan_required',
      title: 'Not in this plan',
      code: 'plan_required',
      feature: 'contacts',
      plan: { key: 'starter', name: 'Starter' },
    });
    expect(made).toBe(0);
  });

  it('is asked after the permission: a caller without it learns nothing of the tier', async () => {
    const { status, body } = await send('POST', '/v1/contacts', CONTACT, { token: 'reader' });
    expect([status, body.code]).toEqual([403, 'not_allowed']);
  });

  it('serves the same request, with the same key, once the organization has the tier', async () => {
    expect((await send('POST', '/v1/contacts', CONTACT, { key: 'same-key-0001' })).status).toBe(403);
    limits.seedAccount(ORG, { state: 'active', plan: 'starter' });
    expect((await send('POST', '/v1/contacts', CONTACT, { key: 'same-key-0001' })).status).toBe(201);
    // From here on the key replays its answer, as ever.
    expect((await send('POST', '/v1/contacts', CONTACT, { key: 'same-key-0001' })).body).toEqual({ id: 'con_1' });
    expect(made).toBe(1);
  });

  it('still deletes, and says so when Voice is not on for the organization', async () => {
    expect((await send('DELETE', '/v1/contacts/con_1')).status).toBe(204);
    const { status, body } = await send('POST', '/v1/contacts', CONTACT, { token: 'stranger' });
    expect([status, body.detail]).toEqual([404, 'Voice is not enabled for this organization.']);
  });

  it('leaves a route nobody has built its 501', async () => {
    const webhook = { url: 'https://hooks.example.com/voice' };
    expect((await send('POST', '/v1/webhooks', webhook)).status).toBe(501);
  });
});

describe('defineRoute', () => {
  const route = (method: 'get' | 'post' | 'delete') =>
    defineRoute(
      { group: 'contacts', planFeature: 'contacts' },
      {
        method,
        path: '/v1/contacts',
        operationId: 'madeUp',
        summary: 'Made up',
        responses: { 200: { description: 'Done', content: { 'application/json': { schema: z.object({}) } } } },
      },
    );

  it('names the feature in the document, and refuses one on a route that reads or deletes', () => {
    expect(route('post')).toMatchObject({ 'x-voice-plan-feature': 'contacts' });
    expect(() => route('get')).toThrow('work on every tier');
    expect(() => route('delete')).toThrow('work on every tier');
  });
});
