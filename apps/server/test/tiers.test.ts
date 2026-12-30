// What each tier may do, through the assembled API (docs/design/billing-design.md, section 3): the real
// billing service and catalog, the gate in front of the routes, and the limits the handlers count.
// One organization per tier, each with every permission, so only the tier decides.

import { randomUUID } from 'node:crypto';
import { ROUTE_CATALOG, voiceRouteMeta } from '@devresponse/voice-api-kit';
import { catalog, ensureCatalog } from '@devresponse/voice-billing-service';
import { PLAN_FEATURES, type PlanFeature } from '@devresponse/voice-contracts';
import { inModule, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import {
  asUi,
  type ConnectorStack,
  OPERATOR_ORG,
  ORG_PERMISSIONS,
  type Person,
  startConnectorStack,
  VOICE,
} from './connector-stack.ts';

let stack: ConnectorStack;
// Registered before the database's own afterAll, which cuts off every connection (connector.test.ts).
afterAll(async () => {
  await (stack as ConnectorStack | undefined)?.stop();
});
const database = useTestDatabase();
const LONG = { timeout: 60_000 };
const DAY_MS = 86_400_000;

const TIERS = ['free', 'starter', 'pro', 'managed'] as const;
type Tier = (typeof TIERS)[number];
const orgOf = (tier: Tier) => `org_tiers_${tier}`;

/** What each tier has. A managed account has it all: it is how Enterprise is sold. */
const HAS: Record<Tier, readonly PlanFeature[]> = {
  free: [],
  starter: ['texts', 'email', 'contacts', 'webhooks', 'outbound'],
  pro: ['texts', 'email', 'contacts', 'webhooks', 'outbound', 'campaigns', 'own_keys'],
  managed: PLAN_FEATURES,
};

const people = {} as Record<Tier, Person>;

/** An account as a payment leaves it: a paid tier, its month begun an hour ago. */
async function putOnTier(orgId: string, plan: 'starter' | 'pro'): Promise<void> {
  const start = new Date(Date.now() - 3_600_000);
  const end = new Date(start.getTime() + 30 * DAY_MS);
  const paid = { state: 'active', plan_key: plan, plan_version: 1, paid_through: end, cycle_start: start } as const;
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'billing', (db) =>
      db
        .insertInto('billing.accounts')
        .values({ org_id: orgId, ...paid, currency: 'CAD', cycle_end: end, cycle_anchor: start })
        .onConflict((oc) => oc.column('org_id').doUpdateSet({ ...paid, cycle_end: end, cycle_anchor: start }))
        .execute(),
    ),
  );
}

/** Back to Free, as when a subscription ends. */
async function putOnFree(orgId: string): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'billing', (db) =>
      db
        .updateTable('billing.accounts')
        .set({ state: 'free', plan_key: null, plan_version: null, paid_through: null })
        .where('org_id', '=', orgId)
        .execute(),
    ),
  );
}

// biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
type Answer = { status: number; body: any };

async function call(tier: Tier, method: string, path: string, body?: unknown, key?: string): Promise<Answer> {
  const token = await stack.kit.voiceToken(people[tier], orgOf(tier));
  const res = await stack.fetch(
    new Request(`${VOICE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': key ?? randomUUID() } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

beforeAll(async () => {
  await database.ready();
  stack = await startConnectorStack(database.url);
  // The hourly job's work: the tiers must be in the database before an account can name one.
  await ensureCatalog(database.db as unknown as Kysely<VoiceDatabase>, catalog, new Date());
  for (const tier of TIERS) {
    await database.seedOrg(orgOf(tier), { name: `The ${tier} one`, timezone: 'America/Toronto', locale: 'en-CA' });
    people[tier] = stack.kit.person([{ id: orgOf(tier), name: `The ${tier} one`, permissions: ORG_PERMISSIONS }]);
  }
  await putOnTier(orgOf('starter'), 'starter');
  await putOnTier(orgOf('pro'), 'pro');
  const operator = stack.kit.person([
    { id: OPERATOR_ORG, name: 'Operator', permissions: ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'] },
  ]);
  await asUi(stack, operator, OPERATOR_ORG, 'PUT', `/v1/ops/billing/accounts/${orgOf('managed')}/managed`, {
    allowances: { voice_minutes: 100, text_segments: 10, transfers: 1, phone_numbers: 0 },
  });
});

/** Every route that names a feature, with made-up IDs in its path. */
const gated = ROUTE_CATALOG.flatMap((route) => {
  const feature = voiceRouteMeta(route)?.planFeature ?? null;
  return feature === null
    ? []
    : [{ feature, method: route.method.toUpperCase(), path: route.path.replace(/\{\w+\}/g, 'none') }];
});

describe('the features of a tier', () => {
  it('has a gated route, or a check of its own, for each feature', () => {
    // Texts are sent as replies in the inbox, where the channel is only known from the thread.
    expect(new Set([...gated.map((route) => route.feature), 'texts'])).toEqual(new Set(PLAN_FEATURES));
  });

  for (const tier of TIERS) {
    it(
      `${tier}: a route is refused exactly when the tier lacks its feature`,
      async () => {
        const refused: string[] = [];
        const expected: string[] = [];
        for (const { feature, method, path } of gated) {
          const label = `${method} ${path}`;
          const { status, body } = await call(tier, method, path, {});
          if (feature === 'campaigns') {
            // Nobody has built campaigns yet: their routes answer as before on every tier.
            expect(body?.code).not.toBe('plan_required');
            continue;
          }
          if (!HAS[tier].includes(feature)) expected.push(label);
          if (body?.code === 'plan_required') {
            refused.push(label);
            expect([status, body.feature]).toEqual([403, feature]);
          }
        }
        expect(refused).toEqual(expected);
      },
      LONG,
    );
  }

  it('names the lowest tier that has it', async () => {
    const contact = { phone: '+14165550188', name: 'Sam' };
    const free = await call('free', 'POST', '/v1/contacts', contact);
    expect(free.body).toMatchObject({
      code: 'plan_required',
      title: 'Not in this plan',
      feature: 'contacts',
      plan: { key: 'starter', name: 'Starter' },
    });
    expect(free.body.detail).toContain('Starter');
    const starter = await call('starter', 'PUT', '/v1/credentials/openai', { api_key: 'made-up' });
    expect(starter.body).toMatchObject({ feature: 'own_keys', plan: { key: 'pro' } });
    const pro = await call('pro', 'POST', '/v1/code-messages', {});
    expect(pro.body).toMatchObject({ feature: 'one_time_codes', plan: { key: 'enterprise' } });
  });

  it('answers the same request once the organization has the tier, and keeps what is there when it ends', async () => {
    const contact = { phone: '+14165550189', name: 'Robin', timezone: 'America/Toronto' };
    const key = randomUUID();
    expect((await call('free', 'POST', '/v1/contacts', contact, key)).status).toBe(403);
    await putOnTier(orgOf('free'), 'starter');
    const made = await call('free', 'POST', '/v1/contacts', contact, key);
    expect(made.status).toBe(201);
    await putOnFree(orgOf('free'));
    // Reading and deleting work on every tier; changing doesn't.
    expect((await call('free', 'GET', '/v1/contacts')).body.items).toHaveLength(1);
    expect((await call('free', 'GET', `/v1/contacts/${made.body.id}`)).status).toBe(200);
    expect((await call('free', 'POST', `/v1/contacts/${made.body.id}/block`, {})).status).toBe(200);
    expect((await call('free', 'POST', '/v1/contacts', contact)).body.code).toBe('plan_required');
    expect((await call('free', 'DELETE', `/v1/contacts/${made.body.id}`)).status).toBe(204);
  });
});

describe('the limits of a tier', () => {
  const agent = (name: string) => ({ name, languages: ['en-CA'] });

  it('has room for the agents of its tier, and pauses the newest when the tier drops', async () => {
    const first = await call('starter', 'POST', '/v1/agents', agent('First'));
    const second = await call('starter', 'POST', '/v1/agents', agent('Second'));
    expect([first.status, second.status]).toEqual([201, 201]);
    const third = await call('starter', 'POST', '/v1/agents', agent('Third'));
    expect(third.status).toBe(403);
    expect(third.body).toMatchObject({ code: 'plan_required', limit: 'agents', plan: { key: 'pro' } });
    expect(third.body.feature).toBeUndefined();

    await putOnFree(orgOf('starter'));
    const paused = async () =>
      (await call('starter', 'GET', '/v1/agents')).body.items.map((one: { name: string; paused: boolean }) => [
        one.name,
        one.paused,
      ]);
    expect(await paused()).toEqual([
      ['First', false],
      ['Second', true],
    ]);
    await putOnTier(orgOf('starter'), 'starter');
    expect(await paused()).toEqual([
      ['First', false],
      ['Second', false],
    ]);
  });

  it('has no number on Free, and only the agreed ones on a managed account', async () => {
    const free = await call('free', 'POST', '/v1/numbers', { phone: '+15145550101' });
    expect(free.body).toMatchObject({ code: 'plan_required', limit: 'phone_numbers', plan: { key: 'starter' } });
    const managed = await call('managed', 'POST', '/v1/numbers', { phone: '+15145550101' });
    expect(managed.status).toBe(403);
    expect(managed.body).toMatchObject({ code: 'plan_required', limit: 'phone_numbers' });
    expect(managed.body.plan).toBeNull();
  });
});
