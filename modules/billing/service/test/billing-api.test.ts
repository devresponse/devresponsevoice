// /v1/billing and the operator's accounts and gifts through the API kit (docs/design/billing-design.md,
// sections 10 and 11): the tiers on offer, the account, its credits, months and history, what the tier
// has, and credits an operator gives.

import { createApiApp, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, OrgTransaction, VoicePermission } from '@devresponse/voice-contracts';
import { withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { ensureCatalog } from '../src/catalog/apply.ts';
import { catalog } from '../src/catalog/catalog.ts';
import { grantCredits } from '../src/credits/ledger.ts';
import { routes } from '../src/routes.ts';
import { scoped } from '../src/tables.ts';
import {
  accountSeed,
  clearLimits,
  ensureOrg,
  type Harness,
  harness,
  managedFor,
  seedAccount,
  servicesFor,
  silentLogger,
} from './helpers.ts';

type Json = Record<string, unknown>;

const database = useTestDatabase();
const ORG = 'org_billing_a';
const OTHER = 'org_billing_b';
const OPERATOR = 'org_devresponse';
const NOW = '2026-12-09T15:00:00.000Z';

function caller(userId: string, permissions: VoicePermission[], orgId: OrgId): KitCaller {
  return {
    userId,
    orgId,
    permissions,
    source: { kind: 'api_key', id: `key_${userId}` },
    tokenId: `tok_${userId}`,
    issuedAt: new Date(Date.parse(NOW) - 60_000),
    expiresAt: new Date(Date.parse(NOW) + 600_000),
  };
}

const OPERATES: VoicePermission[] = ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'];
const CALLERS: Record<string, KitCaller> = {
  owner: caller('usr_owner', ['voice.billing.read'], ORG),
  staff: caller('usr_staff', ['voice.calls.read'], ORG),
  other: caller('usr_other', ['voice.billing.read'], OTHER),
  first: caller('usr_first', OPERATES, OPERATOR),
  second: caller('usr_second', OPERATES, OPERATOR),
  viewer: caller('usr_viewer', ['voice.ops.read'], OPERATOR),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

let h: Harness;
let keys = 0;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  h = harness();
  h.clock.set(NOW);
});

async function call(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  keys += 1;
  const { app } = createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: h.clock.now,
    services: servicesFor(database, h),
  });
  const response = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'idempotency-key': `key-${keys}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Json, headers: response.headers };
}

const get = async (path: string, token = 'owner', headers?: Record<string, string>): Promise<Json> => {
  const { status, body } = await call('GET', path, token, undefined, headers);
  expect([path, status, status === 200 ? null : body]).toEqual([path, 200, null]);
  return body;
};

const run = <T>(work: (tx: OrgTransaction) => Promise<T>, org = ORG): Promise<T> =>
  database.driver.inTransaction(org, work);

/** A 61-second call with a transfer (12.167 credits) and a two-segment text (4 credits). */
async function useSome(): Promise<void> {
  h.clock.set('2026-12-09T14:00:00Z');
  await run((tx) =>
    h.limits.countCall(tx, {
      callId: 'call_1',
      direction: 'inbound',
      paidBy: 'deployment',
      vendor: 'fake',
      answered: true,
      rejected: false,
      billedSeconds: 61,
      transfersConnected: 1,
    }),
  );
  h.clock.set('2026-12-09T14:30:00Z');
  await run((tx) =>
    h.limits.countUse(tx, {
      kind: 'text_sent',
      source: { module: 'sms', id: 'msg_1' },
      quantity: 2,
      paidBy: 'deployment',
      vendor: 'fake',
    }),
  );
  h.clock.set(NOW);
}

describe('GET /v1/billing/plans', () => {
  it('lists the tiers and packs on sale in the account currency, and what each use costs', async () => {
    const plans = await get('/v1/billing/plans');
    expect(plans.currency).toBe('CAD');
    const tiers = plans.plans as Json[];
    expect(tiers.map((tier) => [tier.key, tier.credits, tier.current])).toEqual([
      ['free', 300, true],
      ['starter', 2_000, false],
      ['pro', 6_000, false],
      ['enterprise', null, false],
    ]);
    expect(tiers[2]?.prices).toEqual([
      { id: 'pro-month-cad@1', period: 'month', amount: { amount_minor: 8_700, currency: 'CAD' } },
      { id: 'pro-year-cad@1', period: 'year', amount: { amount_minor: 87_000, currency: 'CAD' } },
    ]);
    expect(tiers[3]).toMatchObject({ agreed: true, limits: null, prices: [] });
    expect(plans.packs).toContainEqual({
      id: 'pack-1000-cad@1',
      credits: 1_000,
      amount: { amount_minor: 2_000, currency: 'CAD' },
    });
    expect(plans.extra_number).toMatchObject({ period: 'month', amount: { amount_minor: 300, currency: 'CAD' } });
    expect(plans.rates).toContainEqual({ event: 'voice_in', credits: 10, per: 60, unit: 'second' });
    expect(plans.trial).toEqual({ plan_key: 'pro', credits: 500, days: 14 });
  });
});

describe('GET /v1/billing/account', () => {
  it('opens a Free account the first time it is read, with the month credits', async () => {
    expect(await get('/v1/billing/account')).toMatchObject({
      state: 'free',
      suspended: false,
      plan: { key: 'free', name: 'Free', version: 1 },
      month_start: NOW,
      month_credits: 300,
      credits: { available: 300, held: 0, left: 300, by_kind: [{ kind: 'plan', left: 300 }] },
      features: [],
      limits: { agents: 1, phone_numbers: 0 },
      trial_ends_at: null,
    });
  });

  it('adds up what the month used and what running calls hold', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 100_000 }));
    await useSome();
    await run((tx) =>
      h.limits.clock(tx, { callId: 'call_2', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 0 }),
    );
    expect(await get('/v1/billing/account')).toMatchObject({
      state: 'active',
      plan: { key: 'pro' },
      month_credits: 6_000,
      credits: { available: 33.833, held: 50, left: 83.833 },
      usage: { credits: 16.167, uncharged_credits: 0, call_seconds: 61, transfers: 1, texts_sent: 2 },
    });
  });

  it('needs a billing permission, and an operator reads it acting as the organization', async () => {
    for (const path of ['account', 'credits', 'plans', 'cycles', 'ledger']) {
      expect([path, (await call('GET', `/v1/billing/${path}`, 'staff')).status]).toEqual([path, 403]);
    }
    await seedAccount(database, ORG, accountSeed());
    const seen = await get('/v1/billing/account', 'viewer', { 'DR-Act-As': ORG });
    expect(seen).toMatchObject({ state: 'active', plan: { key: 'pro' } });
  });
});

describe('GET /v1/billing/credits', () => {
  it('lists what is left in the order it is used, a frozen lot included but not counted', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 100_000 }));
    const at = h.clock.now();
    await run((tx) =>
      scoped(tx, async (db) => {
        const lot = { orgId: ORG, kind: 'pack', expiresAt: null, now: at } as const;
        const earlier = new Date(at.getTime() - 60_000);
        await grantCredits(db, { ...lot, milli: 500_000, startsAt: earlier, sourceKey: 'order:1' });
        await grantCredits(db, { ...lot, milli: 1_000_000, startsAt: at, sourceKey: 'order:2' });
        await db
          .updateTable('billing.credit_lots')
          .set({ frozen_at: at })
          .where('source_key', '=', 'order:2')
          .execute();
      }),
    );
    const { balance, lots } = await get('/v1/billing/credits');
    expect(balance).toEqual({
      available: 600,
      held: 0,
      left: 600,
      by_kind: [
        { kind: 'plan', left: 100 },
        { kind: 'pack', left: 500 },
      ],
    });
    expect((lots as Json[]).map((lot) => [lot.kind, lot.left, lot.frozen, lot.ends_at])).toEqual([
      ['plan', 100, false, '2026-12-16T17:00:00.000Z'],
      ['pack', 500, false, null],
      ['pack', 1_000, true, null],
    ]);
  });
});

describe('GET /v1/billing/entitlements', () => {
  it('tells every member what the tier has, and the lowest tier for what it lacks', async () => {
    const free = await get('/v1/billing/entitlements', 'staff');
    expect(free).toMatchObject({ plan: { key: 'free' }, state: 'free', credits_left: true, limits: { agents: 1 } });
    expect(free.features).toContainEqual({
      feature: 'texts',
      included: false,
      plan: { key: 'starter', name: 'Starter' },
    });
    expect(free.features).toContainEqual({ feature: 'own_keys', included: false, plan: { key: 'pro', name: 'Pro' } });

    await seedAccount(database, ORG, accountSeed({ state: 'managed', managed: managedFor(0), remainingMilli: 0 }));
    const agreed = await get('/v1/billing/entitlements', 'staff');
    expect(agreed).toMatchObject({ plan: { key: 'enterprise' }, credits_left: false, limits: null });
    expect((agreed.features as Json[]).every((feature) => feature.included)).toBe(true);
  });
});

describe('GET /v1/billing/ledger', () => {
  it('has one line per use and per credits that came, newest first, page by page', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 100_000 }));
    await useSome();
    const all = (await get('/v1/billing/ledger')).items as Json[];
    expect(
      all.map((line) => [line.type, line.credits, (line.use as Json | null)?.kind ?? (line.lot as Json).kind]),
    ).toEqual([
      ['use', -4, 'sms'],
      ['use', -2, 'transfers'],
      ['use', -10.167, 'voice_in_seconds'],
      ['grant', 100, 'plan'],
    ]);
    expect(all[2]?.use).toEqual({
      kind: 'voice_in_seconds',
      quantity: 61,
      source: { module: 'calls', id: 'call_1' },
      free: null,
      note: null,
      uncharged_credits: 0,
    });

    const paged: unknown[] = [];
    let cursor: unknown = null;
    do {
      const page = await get(`/v1/billing/ledger?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`);
      paged.push(...(page.items as Json[]));
      cursor = page.next_cursor;
    } while (cursor !== null);
    expect(paged).toEqual(all);
    // Another organization sees none of it: only the credits its own first read brought.
    expect((await get('/v1/billing/ledger', 'other')).items).toEqual([]);
  });

  it('filters by month and by what a line is, and says why a use was free', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 100_000 }));
    await useSome();
    await run((tx) =>
      h.limits.countUse(tx, {
        kind: 'email',
        source: { module: 'email', id: 'mail_1' },
        quantity: 1,
        paidBy: 'deployment',
        vendor: 'fake',
      }),
    );
    const uses = (await get('/v1/billing/ledger?type=use')).items as Json[];
    expect(uses.map((line) => (line.use as Json).kind)).toEqual(['emails', 'sms', 'transfers', 'voice_in_seconds']);
    expect(uses[0]).toMatchObject({ credits: 0, use: { free: 'not_priced' } });
    expect((await get('/v1/billing/ledger?type=credits')).items as Json[]).toHaveLength(1);
    const { month_start } = await get('/v1/billing/account');
    expect((await get(`/v1/billing/ledger?month_start=${month_start}`)).items as Json[]).toHaveLength(5);
    expect((await get('/v1/billing/ledger?month_start=2025-01-01T00:00:00Z')).items).toEqual([]);
  });

  it('refuses a cursor it did not write', async () => {
    const cursor = Buffer.from(JSON.stringify({ v: 1, p: { at: "now() '", side: 'use', id: '1' } })).toString(
      'base64url',
    );
    expect((await call('GET', `/v1/billing/ledger?cursor=${cursor}`, 'owner')).status).toBe(422);
  });
});

describe('GET /v1/billing/cycles', () => {
  it('lists the months with what each brought and used, newest first', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 100_000 }));
    await useSome();
    h.clock.set('2026-12-15T18:00:00Z');
    await run((tx) => h.limits.rollCycle(tx));
    const first = await get('/v1/billing/cycles?limit=1');
    expect(first.items as Json[]).toMatchObject([{ month_start: '2026-12-15T17:00:00.000Z', usage: { credits: 0 } }]);
    const second = await get(`/v1/billing/cycles?limit=1&cursor=${first.next_cursor}`);
    expect(second).toMatchObject({
      items: [{ month_start: '2026-11-15T17:00:00.000Z', month_credits: 6_000, usage: { credits: 16.167 } }],
      next_cursor: null,
    });
  });
});

describe('the operator accounts', () => {
  it('lists every account with its credits, by state and page by page, as one account is shown', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 100_000 }));
    await get('/v1/billing/account', 'other');
    const all = (await get('/v1/ops/billing/accounts', 'viewer')).items as Json[];
    expect(
      all.map((account) => [account.org_id, account.org_name, account.plan_key, (account.credits as Json).left]),
    ).toEqual([
      [ORG, `Test ${ORG}`, 'pro', 100],
      [OTHER, `Test ${OTHER}`, 'free', 300],
    ]);
    expect(await get(`/v1/ops/billing/accounts/${ORG}`, 'viewer')).toEqual(all[0]);
    expect(((await get('/v1/ops/billing/accounts?state=free', 'viewer')).items as Json[]).map((a) => a.org_id)).toEqual(
      [OTHER],
    );
    const page = await get('/v1/ops/billing/accounts?limit=1', 'viewer');
    const next = await get(`/v1/ops/billing/accounts?limit=1&cursor=${page.next_cursor}`, 'viewer');
    expect([...(page.items as Json[]), ...(next.items as Json[])]).toEqual(all);
    expect(next.next_cursor).toBeNull();
  });

  it('is found for no organization Voice does not serve, and by no organization', async () => {
    expect((await call('GET', '/v1/ops/billing/accounts/org_nobody', 'viewer')).status).toBe(404);
    expect((await call('GET', '/v1/ops/billing/accounts', 'owner')).status).toBe(403);
  });

  it('shows the catalog and its last run', async () => {
    await ensureCatalog(database.db, catalog, h.clock.now());
    const shown = await get('/v1/ops/billing/catalog', 'viewer');
    expect(shown.file_hash).toBe(catalog.hash);
    expect(shown.catalog).toEqual(JSON.parse(JSON.stringify(catalog.file)));
    expect(shown.last_run).toMatchObject({ kind: 'apply', status: 'done', file_hash: catalog.hash });
  });
});

describe('credits an operator gives', () => {
  const GIFTS = `/v1/ops/billing/accounts/${ORG}/credits`;
  const give = (credits: number, token = 'first', more: Json = {}) =>
    call('POST', GIFTS, token, { credits, reason: 'Sorry for the outage', ...more });
  const left = async () => ((await get('/v1/billing/account')).credits as Json).left;

  it('are usable at once up to 5,000, and the organization reads why', async () => {
    const { status, body } = await give(5_000, 'first', { ends_at: '2027-01-09T15:00:00Z' });
    expect(status).toBe(201);
    expect(body).toMatchObject({
      org_id: ORG,
      credits: 5_000,
      status: 'given',
      requested_by: 'usr_first',
      decided_by: null,
      ends_at: '2027-01-09T15:00:00.000Z',
    });
    expect(await left()).toBe(5_300);
    const [line] = (await get('/v1/billing/ledger?type=credits')).items as Json[];
    expect(line).toMatchObject({ type: 'grant', credits: 5_000, lot: { kind: 'gift', note: 'Sorry for the outage' } });
  });

  it('wait for another operator past 5,000 in 30 days, also in small gifts', async () => {
    await give(4_000);
    const { body: waiting } = await give(1_001);
    expect(waiting).toMatchObject({ status: 'waiting', decided_at: null });
    expect(await left()).toBe(4_300);
    const approve = `${GIFTS}/${waiting.id}/approve`;
    expect((await call('POST', approve, 'first')).status).toBe(403);
    expect((await call('POST', approve, 'viewer')).status).toBe(403);
    const approved = await call('POST', approve, 'second');
    expect([approved.status, approved.body.status, approved.body.decided_by]).toEqual([200, 'given', 'usr_second']);
    expect(await left()).toBe(5_301);
    expect((await call('POST', approve, 'second')).status).toBe(409);
    expect(await left()).toBe(5_301);

    // Approved ones don't count, and the window moves on.
    expect((await give(1_000)).body.status).toBe('given');
    expect((await give(1)).body.status).toBe('waiting');
    h.clock.set('2027-01-09T15:00:01Z');
    expect((await give(5_000)).body.status).toBe('given');
  });

  it('can be declined, also by who asked, and never come then', async () => {
    const { body: gift } = await give(9_000);
    const declined = await call('POST', `${GIFTS}/${gift.id}/decline`, 'first');
    expect([declined.status, declined.body.status]).toEqual([200, 'declined']);
    expect((await call('POST', `${GIFTS}/${gift.id}/approve`, 'second')).status).toBe(409);
    expect(await left()).toBe(300);
  });

  it('are listed across organizations, by state and organization', async () => {
    await give(10);
    h.clock.advance(1_000);
    await call('POST', `/v1/ops/billing/accounts/${OTHER}/credits`, 'first', { credits: 6_000, reason: 'Pilot' });
    const list = async (query: string) =>
      ((await get(`/v1/ops/billing/gifts${query}`, 'viewer')).items as Json[]).map((gift) => gift.org_name);
    expect(await list('')).toEqual([`Test ${OTHER}`, `Test ${ORG}`]);
    expect(await list('?status=waiting')).toEqual([`Test ${OTHER}`]);
    expect(await list(`?org_id=${ORG}`)).toEqual([`Test ${ORG}`]);
    const page = await get('/v1/ops/billing/gifts?limit=1', 'viewer');
    expect(await list(`?limit=1&cursor=${page.next_cursor}`)).toEqual([`Test ${ORG}`]);
  });

  it('refuse an end in the past, a part of a credit, another organization, and other keys', async () => {
    expect((await give(10, 'first', { ends_at: '2026-12-01T00:00:00Z' })).status).toBe(422);
    expect((await give(0.5)).status).toBe(422);
    expect((await give(10, 'viewer')).status).toBe(403);
    expect((await give(10, 'owner')).status).toBe(403);
    const { body: gift } = await give(9_000);
    const elsewhere = `/v1/ops/billing/accounts/${OTHER}/credits/${gift.id}/approve`;
    expect((await call('POST', elsewhere, 'second')).status).toBe(404);
  });

  it('are given once when two operators approve at the same moment', async () => {
    const { body: gift } = await give(9_000);
    CALLERS.third = caller('usr_third', OPERATES, OPERATOR);
    const answers = await Promise.all(
      ['second', 'third'].map((token) => call('POST', `${GIFTS}/${gift.id}/approve`, token)),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(await left()).toBe(9_300);
    const lots = await withPlatform(database.db, (tx) =>
      scoped(tx, (db) => db.selectFrom('billing.credit_lots').select('id').where('kind', '=', 'gift').execute()),
    );
    expect(lots).toHaveLength(1);
  });
});
