// PUT and DELETE /v1/ops/billing/accounts/{org}/managed through the API kit (14.6, 14.7; contracts
// Q196, Q253): the operator puts an organization on a managed plan and ends it, with If-Match.

import { createApiApp, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { routes } from '../src/routes.ts';
import { LIMITS_CHANGED_EVENT, limitsChanged } from '../src/service.ts';
import { scoped } from '../src/tables.ts';
import {
  accountSeed,
  clearLimits,
  ensureOrg,
  type Harness,
  harness,
  outboxEvents,
  seedAccount,
  servicesFor,
  silentLogger,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_managed_a';
const OTHER = 'org_managed_b';
const OPERATOR = 'org_devresponse';
const NOW = new Date('2026-12-09T15:00:00Z');

function caller(permissions: VoicePermission[], orgId: OrgId): KitCaller {
  return {
    userId: 'usr_1',
    orgId,
    permissions,
    source: { kind: 'api_key', id: 'key_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  operator: caller(['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], OPERATOR),
  opsWithoutBilling: caller(['voice.ops.read', 'voice.ops.manage'], OPERATOR),
  orgBilling: caller(['voice.billing.manage'], ORG),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

let h: Harness;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  h = harness();
  h.clock.set(NOW);
});

function app() {
  return createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: () => NOW,
    services: servicesFor(database, h),
  });
}

function request(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://voice.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const PUT_BODY = { allowances: { voice_minutes: 1_000, text_segments: 500, transfers: 100, phone_numbers: 3 } };
const PATH = `/v1/ops/billing/accounts/${ORG}/managed`;

describe('PUT /v1/ops/billing/accounts/{org}/managed', () => {
  it('puts a Free organization on a managed plan with outbound on and the 30-minute call limit, keeping its cycle', async () => {
    const api = app();
    const before = await database.driver.inTransaction(ORG, (tx) => h.limits.effect(tx));
    expect(before.state).toBe('free');
    const response = await api.app.request(request('PUT', PATH, 'operator', PUT_BODY));
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      org_id: ORG,
      state: 'managed',
      currency: 'CAD',
      cycle_start: before.cycleStart.toISOString(),
      call_limit_seconds: 1_800,
      allowances: PUT_BODY.allowances,
      usage: {
        // 1,000 minutes, 500 texts and 100 transfers cost 11,200 credits.
        included_seconds: 67_200,
        used_seconds: 0,
        outbound_seconds: 0,
        overage_amount: { amount_minor: 0, currency: 'CAD' },
      },
    });
    expect(response.headers.get('etag')).not.toBeNull();
    const terms = await database.driver.inTransaction(ORG, (tx) => h.limits.managedTerms(tx));
    expect(terms).toEqual({
      allowances: { voiceMinutes: 1_000, textSegments: 500, transfers: 100, phoneNumbers: 3 },
      callLimitSeconds: null,
      outboundAllowed: true,
    });
    const effect = await database.driver.inTransaction(ORG, (tx) => h.limits.effect(tx));
    expect(effect).toMatchObject({ state: 'managed', limits: 'managed', outbound: 'all' });
    // Another organization's account is untouched.
    expect((await database.driver.inTransaction(OTHER, (tx) => h.limits.effect(tx))).state).toBe('free');
  });

  it("sets the operator's call limit, and a second PUT changes the allowances but keeps the outbound switch", async () => {
    const api = app();
    await api.app.request(request('PUT', PATH, 'operator', { ...PUT_BODY, call_limit_seconds: 900 }));
    expect((await database.driver.inTransaction(ORG, (tx) => h.limits.effect(tx))).callLimitSeconds).toBe(900);
    await database.driver.inTransaction(ORG, (tx) => h.limits.changeManagedTerms(tx, { outboundAllowed: false }));
    const again = await api.app.request(
      request('PUT', PATH, 'operator', { allowances: { ...PUT_BODY.allowances, voice_minutes: 2_000 } }),
    );
    expect(again.status).toBe(200);
    expect(await database.driver.inTransaction(ORG, (tx) => h.limits.managedTerms(tx))).toEqual({
      allowances: { voiceMinutes: 2_000, textSegments: 500, transfers: 100, phoneNumbers: 3 },
      callLimitSeconds: null,
      outboundAllowed: false,
    });
  });

  it('gives the credits the terms bring, or the ones the operator names, and moves the month by the difference', async () => {
    const api = app();
    const left = async () => (await database.driver.inTransaction(ORG, (tx) => h.limits.counters(tx))).remainingMilli;
    expect(await left()).toBe(300_000);
    await api.app.request(request('PUT', PATH, 'operator', PUT_BODY));
    expect(await left()).toBe(11_200_000);
    const named = await api.app.request(
      request('PUT', PATH, 'operator', { allowances: { ...PUT_BODY.allowances, ai_credits: 20_000 } }),
    );
    expect(((await named.json()) as { allowances: unknown }).allowances).toEqual({
      ...PUT_BODY.allowances,
      ai_credits: 20_000,
    });
    expect(await left()).toBe(20_000_000);
    await api.app.request(request('DELETE', PATH, 'operator'));
    expect(await left()).toBe(300_000);
  });

  it('answers 412 when If-Match names another version, and goes ahead with the current ETag', async () => {
    const api = app();
    const first = await api.app.request(request('PUT', PATH, 'operator', PUT_BODY));
    const etag = first.headers.get('etag') ?? '';
    const stale = await api.app.request(request('PUT', PATH, 'operator', PUT_BODY, { 'if-match': '"not-current"' }));
    expect(stale.status).toBe(412);
    const fresh = await api.app.request(request('PUT', PATH, 'operator', PUT_BODY, { 'if-match': etag }));
    expect(fresh.status).toBe(200);
  });

  it('takes the ETag of a GET although a call came in between, and not after a change of the terms', async () => {
    const api = app();
    await api.app.request(request('PUT', PATH, 'operator', PUT_BODY));
    const read = (headers = {}) =>
      api.app.request(request('GET', PATH.replace('/managed', ''), 'operator', undefined, headers));
    const etag = (await read()).headers.get('etag') ?? '';
    expect((await read({ 'if-none-match': etag })).status).toBe(304);
    const call = {
      direction: 'inbound' as const,
      paidBy: 'deployment' as const,
      vendor: 'fake',
      answered: true,
      rejected: false,
      billedSeconds: 60,
      transfersConnected: 0,
    };
    await database.driver.inTransaction(ORG, (tx) => h.limits.countCall(tx, { callId: 'call_between', ...call }));
    // Its credits changed, so nobody goes on seeing the old ones.
    expect((await read({ 'if-none-match': etag })).status).toBe(200);
    const more = { allowances: { ...PUT_BODY.allowances, voice_minutes: 1_500 } };
    expect((await api.app.request(request('PUT', PATH, 'operator', more, { 'if-match': etag }))).status).toBe(200);
    // Somebody else changed the terms since this page was read.
    expect((await api.app.request(request('PUT', PATH, 'operator', PUT_BODY, { 'if-match': etag }))).status).toBe(412);
  });

  it('refuses an organization with a paid subscription (409), one not enabled for Voice (404), and bad input (422)', async () => {
    const api = app();
    await seedAccount(database, ORG, accountSeed());
    expect((await api.app.request(request('PUT', PATH, 'operator', PUT_BODY))).status).toBe(409);
    expect(
      (await api.app.request(request('PUT', '/v1/ops/billing/accounts/org_not_enabled/managed', 'operator', PUT_BODY)))
        .status,
    ).toBe(404);
    const negative = { allowances: { ...PUT_BODY.allowances, voice_minutes: -1 } };
    expect(
      (await api.app.request(request('PUT', `/v1/ops/billing/accounts/${OTHER}/managed`, 'operator', negative))).status,
    ).toBe(422);
    // More than a month's credits can be counted in.
    const enormous = { allowances: { ...PUT_BODY.allowances, voice_minutes: Number.MAX_SAFE_INTEGER } };
    expect(
      (await api.app.request(request('PUT', `/v1/ops/billing/accounts/${OTHER}/managed`, 'operator', enormous))).status,
    ).toBe(422);
  });

  it("needs the operator's voice.billing.manage, never an organization's own", async () => {
    const api = app();
    expect((await api.app.request(request('PUT', PATH, 'opsWithoutBilling', PUT_BODY))).status).toBe(403);
    expect([403, 404]).toContain((await api.app.request(request('PUT', PATH, 'orgBilling', PUT_BODY))).status);
  });
});

describe('DELETE /v1/ops/billing/accounts/{org}/managed', () => {
  it('ends the managed plan: Free limits and outbound off, the month and its use kept', async () => {
    const api = app();
    await api.app.request(request('PUT', PATH, 'operator', PUT_BODY));
    await database.driver.inTransaction(ORG, (tx) =>
      h.limits.countCall(tx, {
        callId: 'call_managed_1',
        direction: 'inbound',
        paidBy: 'deployment',
        vendor: 'fake',
        answered: true,
        rejected: false,
        billedSeconds: 120,
        transfersConnected: 0,
      }),
    );
    const response = await api.app.request(request('DELETE', PATH, 'operator'));
    expect(response.status).toBe(204);
    const effect = await database.driver.inTransaction(ORG, (tx) => h.limits.effect(tx));
    expect(effect).toMatchObject({ state: 'free', limits: 'free', outbound: 'off' });
    expect(await database.driver.inTransaction(ORG, (tx) => h.limits.managedTerms(tx))).toBeNull();
    expect((await database.driver.inTransaction(ORG, (tx) => h.limits.counters(tx))).callSeconds).toBe(120);
  });

  it("answers 409 for an account that isn't managed", async () => {
    const api = app();
    expect((await api.app.request(request('DELETE', PATH, 'operator'))).status).toBe(409);
  });
});

describe('The internal event billing.limits.changed.v1', () => {
  it('is published by PUT, changeManagedTerms and DELETE with the terms that apply after each, and not by a refused change', async () => {
    const api = app();
    expect((await api.app.request(request('DELETE', PATH, 'operator'))).status).toBe(409);
    expect(await outboxEvents(database, LIMITS_CHANGED_EVENT)).toEqual([]);
    await api.app.request(request('PUT', PATH, 'operator', { ...PUT_BODY, call_limit_seconds: 900 }));
    await database.driver.inTransaction(ORG, (tx) => h.limits.changeManagedTerms(tx, { outboundAllowed: false }));
    // A change that changes nothing publishes nothing.
    await database.driver.inTransaction(ORG, (tx) => h.limits.changeManagedTerms(tx, {}));
    await api.app.request(request('DELETE', PATH, 'operator'));
    const events = await outboxEvents(database, LIMITS_CHANGED_EVENT);
    expect(events.map((e) => [e.org_id, e.aggregate_type, e.aggregate_id])).toEqual([
      [ORG, 'billing_account', ORG],
      [ORG, 'billing_account', ORG],
      [ORG, 'billing_account', ORG],
    ]);
    expect(events[0]?.payload).toMatchObject({
      change: 'managed_put',
      state: 'managed',
      limits: 'managed',
      outbound: 'all',
      plan: { key: 'enterprise', version: 1 },
      call_limit_seconds: 900,
      allowances: PUT_BODY.allowances,
    });
    expect(events[1]?.payload).toMatchObject({ change: 'managed_terms', state: 'managed', outbound: 'off' });
    expect(events[2]?.payload).toMatchObject({
      change: 'managed_ended',
      state: 'free',
      limits: 'free',
      outbound: 'off',
      call_limit_seconds: 1_800,
      plan: { key: 'free', version: 1 },
      allowances: null,
    });
    const versions = await outboxVersions();
    expect(versions[0]).toBeLessThan(versions[1] ?? 0);
    expect(versions[1]).toBeLessThan(versions[2] ?? 0);
  });
});

/** The aggregate versions of the billing outbox's limits events, oldest first. */
async function outboxVersions(): Promise<number[]> {
  const rows = await withPlatform(database.db, (tx) =>
    inModule(tx, 'billing', (trx) =>
      trx
        .selectFrom('billing.outbox')
        .select('aggregate_version')
        .where('type', '=', LIMITS_CHANGED_EVENT)
        .orderBy('occurred_at')
        .orderBy('id')
        .execute(),
    ),
  );
  return rows.map((row) => Number(row.aggregate_version));
}

describe('billing.limits.changed.v1 versions (review item 29)', () => {
  it('a change committed later carries a higher version, whichever transaction began first', async () => {
    // Opens the account first.
    await database.driver.inTransaction(ORG, (tx) => h.limits.snapshot(tx));
    let releaseFirst = (): void => {};
    const firstMayGoOn = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted = (): void => {};
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    // The first transaction begins (its now() is fixed), then waits while the second commits.
    const first = withOrg(database.db, ORG, async (tx) => {
      await scoped(tx, (db) => sql`select now()`.execute(db));
      firstStarted();
      await firstMayGoOn;
      await scoped(tx, (db) => db.updateTable('billing.accounts').set({ outbound: 'all' }).execute());
      await limitsChanged(tx, await h.limits.snapshot(tx), 'managed_terms');
    });
    await started;
    await withOrg(database.db, ORG, async (tx) => {
      await scoped(tx, (db) => db.updateTable('billing.accounts').set({ outbound: 'off' }).execute());
      await limitsChanged(tx, await h.limits.snapshot(tx), 'managed_terms');
    });
    releaseFirst();
    await first;
    const [second, last] = await outboxVersions();
    expect(last).toBeGreaterThan(second ?? Number.POSITIVE_INFINITY);
  });
});
