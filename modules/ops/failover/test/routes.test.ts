// /v1/ops/vendors (10.4 "Vendors"; 7.2 to 7.4) through the API kit's app: the list with levels,
// health and breakers; an operator's failover, switch-back and prepare, their events and refusals;
// and a dependency with no binding row yet.

import { createApiApp, KitTokenError, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  BREAKER_RULE,
  type Carrier,
  type KitCaller,
  type TextModel,
  VENDOR_SWITCHING,
  VendorError,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import { FakeVoiceEngine, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { FakeNotifications } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { AdapterFactories } from '@devresponse/voice-jobs';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import type { SwitchMade } from '../src/alerts.ts';
import { routes } from '../src/routes.ts';
import {
  contractAdapters,
  createHarness,
  type Harness,
  outboxEvents,
  silentLogger,
  storedBinding,
  writeBinding,
} from './helpers.ts';

const database = useTestDatabase();
const OPERATOR_ORG = 'org_devresponse';
const SWITCH_BACK_MS = VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS;

function caller(permissions: VoicePermission[], userId = 'user_operator'): KitCaller {
  return {
    userId,
    orgId: OPERATOR_ORG,
    permissions,
    source: { kind: 'api_key', id: `key_${userId}` },
    tokenId: `tok_${userId}`,
    issuedAt: new Date('2026-12-09T08:00:00Z'),
    expiresAt: new Date('2026-12-09T23:00:00Z'),
  };
}

const CALLERS: Record<string, KitCaller> = {
  manager: caller(['voice.ops.read', 'voice.ops.manage']),
  billing: caller(['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], 'user_billing'),
  reader: caller(['voice.ops.read'], 'user_reader'),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new KitTokenError('bad_signature', 'unknown test token');
    return found;
  },
};

/** Engines from the contracts' fake, so `prepare` is the engine's own (10.6). */
function adaptersWithEngines(): AdapterFactories {
  const engines = {
    'gpt-live': new FakeVoiceEngine({ engine: 'gpt-live' }),
    ultravox: new FakeVoiceEngine({ engine: 'ultravox' }),
  };
  const carrier = (id: 'twilio' | 'telnyx') => () => ({ id, vendor: id }) as unknown as Carrier;
  const model = (id: 'openai' | 'anthropic', failing: boolean) => (): TextModel => ({
    id,
    vendor: id === 'openai' ? 'openai' : null,
    complete: async () => 'fake reply',
    check: async () => {
      if (failing) throw new VendorError({ kind: 'auth', adapter: id, message: 'no key configured' });
    },
  });
  return {
    ...contractAdapters().adapters,
    'voice.outbound': { 'gpt-live': () => engines['gpt-live'], ultravox: () => engines.ultravox },
    carrier: { twilio: carrier('twilio'), telnyx: carrier('telnyx') },
    'carrier.numbers': { twilio: carrier('twilio'), telnyx: carrier('telnyx') },
    'llm.jobs': { openai: model('openai', false), anthropic: model('anthropic', true) },
  };
}

let harness: Harness | null = null;
afterEach(() => {
  harness?.dispose();
  harness = null;
});

let keys = 0;

async function setup(options: { wired?: boolean } = {}) {
  const adapters = adaptersWithEngines();
  const effects: SwitchMade[] = [];
  const record = async (made: SwitchMade) => void effects.push(made);
  harness = await createHarness(database, {
    adapters,
    effects: { email: record, carrier: record, 'carrier.numbers': record },
  });
  const h = harness;
  const { db } = await database.ready();
  await writeBinding(db, fakeBinding('email', ['alpha', 'beta', 'gamma'], { levels: { gamma: 'coded' } }));
  await writeBinding(db, fakeBinding('voice.outbound', ['gpt-live', 'ultravox'], { levels: { ultravox: 'coded' } }));
  await writeBinding(db, fakeBinding('payments', ['stripe', 'authorizenet']));
  await writeBinding(db, fakeBinding('carrier', ['twilio', 'telnyx']));
  await writeBinding(db, fakeBinding('carrier.numbers', ['twilio', 'telnyx']));
  await writeBinding(db, fakeBinding('llm.jobs', ['openai', 'anthropic'], { levels: { anthropic: 'coded' } }));
  await writeBinding(
    db,
    fakeBinding('search.index', ['postgres', 'turbopuffer'], { levels: { turbopuffer: 'coded' } }),
  );
  await h.lookup.refresh();
  const found: Services = {
    db,
    adapters: h.lookup,
    notifications: new FakeNotifications(),
    jobs: {
      send: sendNothing(),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: h.clock.now,
    logger: silentLogger,
    domains:
      options.wired === false
        ? {}
        : { credentials: h.credentials, platformEvents: h.events, failover: h.failover, health: h.failover },
  };
  const { app } = createApiApp({
    verifier,
    routers: [routes],
    services: found,
    logger: silentLogger,
    now: h.clock.now,
  });
  const call = async (method: 'GET' | 'POST', path: string, token: string, body?: unknown) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (method === 'POST') {
      keys += 1;
      headers['idempotency-key'] = `idem-${keys}`;
    }
    const response = await app.fetch(
      new Request(`http://voice.test${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { h, call, adapters, effects };
}

type Listed = { dependency: string; active_adapter: string; adapters: Array<Record<string, unknown>> };

describe('GET /v1/ops/vendors', () => {
  it('lists every binding with each adapter level, breaker, health and last check; no row, no entry', async () => {
    const { h, call } = await setup();
    await h.failover.withFailover('email', async () => 'sent');
    const { status, body } = await call('GET', '/v1/ops/vendors', 'reader');
    expect(status).toBe(200);
    const items = body.items as Listed[];
    expect(items.map((item) => item.dependency)).toEqual([
      'carrier',
      'carrier.numbers',
      'email',
      'llm.jobs',
      'payments',
      'search.index',
      'voice.outbound',
    ]);
    const email = items.find((item) => item.dependency === 'email');
    expect(email?.active_adapter).toBe('alpha');
    expect(email?.adapters).toEqual([
      { id: 'alpha', level: 'live', healthy: true, breaker: 'closed', checked_at: h.clock.now().toISOString() },
      { id: 'beta', level: 'ready', healthy: false, breaker: 'closed', checked_at: null },
      { id: 'gamma', level: 'coded', healthy: false, breaker: 'closed', checked_at: null },
    ]);
  });

  it('shows an open breaker as unhealthy', async () => {
    const { h, call } = await setup();
    for (let i = 0; i < BREAKER_RULE.MIN_ATTEMPTS; i += 1) {
      await h.failover
        .withFailover('payments', async (adapter) => {
          throw new VendorError({ kind: 'unavailable', adapter: adapter.id, message: 'down' });
        })
        .catch(() => undefined);
    }
    const items = (await call('GET', '/v1/ops/vendors', 'reader')).body.items as Listed[];
    const stripe = items.find((item) => item.dependency === 'payments')?.adapters[0];
    expect(stripe).toMatchObject({ id: 'stripe', breaker: 'open', healthy: false });
  });
});

describe('POST /v1/ops/vendors/{dependency}/failover', () => {
  it('moves new work to the next Ready adapter, records the operator and emits vendor.failover', async () => {
    const { h, call } = await setup();
    const { status, body } = await call('POST', '/v1/ops/vendors/email/failover', 'manager', { reason: 'drill' });
    expect(status).toBe(200);
    expect(body.active_adapter).toBe('beta');
    expect(h.events.ofType('vendor.failover').map((event) => event.data)).toEqual([
      { dependency: 'email', from_adapter: 'alpha', to_adapter: 'beta', switched_by: 'user_operator' },
    ]);
    await h.advance(5_000);
    expect(await h.failover.withFailover('email', async (adapter) => adapter.id)).toBe('beta');
  });

  it('moves carrier.numbers with carrier, emits an event for each and runs each effect once (7.1; contracts Q1)', async () => {
    const { h, call, effects } = await setup();
    const { status, body } = await call('POST', '/v1/ops/vendors/carrier/failover', 'manager', {
      reason: 'carrier outage',
    });
    expect(status).toBe(200);
    expect(body.active_adapter).toBe('telnyx');
    const { db } = await database.ready();
    expect((await storedBinding(db, 'carrier.numbers')).active).toBe('telnyx');
    expect(h.events.ofType('vendor.failover').map((event) => event.data.dependency)).toEqual([
      'carrier',
      'carrier.numbers',
    ]);
    expect(effects.map((m) => [m.dependency, m.from, m.to, m.kind])).toEqual([
      ['carrier', 'twilio', 'telnyx', 'failover'],
      ['carrier.numbers', 'twilio', 'telnyx', 'failover'],
    ]);
  });

  it('refuses a Coded target, the active adapter, the primary, an unknown adapter and a dependency with no row', async () => {
    const { call } = await setup();
    expect((await call('POST', '/v1/ops/vendors/email/failover', 'manager', { to: 'gamma', reason: 'x' })).status).toBe(
      409,
    );
    expect((await call('POST', '/v1/ops/vendors/email/failover', 'manager', { to: 'alpha', reason: 'x' })).status).toBe(
      409,
    );
    expect((await call('POST', '/v1/ops/vendors/email/failover', 'manager', { to: 'delta', reason: 'x' })).status).toBe(
      404,
    );
    const missing = await call('POST', '/v1/ops/vendors/storage/failover', 'manager', { reason: 'x' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('not_found');
    await call('POST', '/v1/ops/vendors/email/failover', 'manager', { reason: 'x' });
    const toPrimary = await call('POST', '/v1/ops/vendors/email/failover', 'manager', { to: 'alpha', reason: 'x' });
    expect(toPrimary.status).toBe(409);
    expect(String(toPrimary.body.detail)).toContain('switch-back');
  });

  it('needs voice.billing.manage to switch payments, and lets an operator switch it although it never switches by itself', async () => {
    const { call } = await setup();
    expect((await call('POST', '/v1/ops/vendors/payments/failover', 'manager', { reason: 'x' })).status).toBe(403);
    const switched = await call('POST', '/v1/ops/vendors/payments/failover', 'billing', { reason: 'stripe outage' });
    expect(switched.status).toBe(200);
    expect(switched.body.active_adapter).toBe('authorizenet');
  });

  it('is refused to a reader', async () => {
    const { call } = await setup();
    expect((await call('POST', '/v1/ops/vendors/email/failover', 'reader', { reason: 'x' })).status).toBe(403);
  });
});

describe('POST /v1/ops/vendors/{dependency}/switch-back', () => {
  it("switches back only once the primary's probes have passed for 15 minutes, and emits vendor.switched_back", async () => {
    const { h, call, effects } = await setup();
    await call('POST', '/v1/ops/vendors/email/failover', 'manager', { reason: 'drill' });
    const probe = async (ok: boolean) => {
      const base = {
        dependency: 'email' as const,
        adapter: 'alpha',
        account: { kind: 'default' as const },
        latencyMs: 1,
        probe: true,
        at: h.clock.now(),
      };
      await h.failover.record(ok ? { ...base, ok: true } : { ...base, ok: false, failure: 'timeout' });
    };
    expect((await call('POST', '/v1/ops/vendors/email/switch-back', 'manager', { reason: 'x' })).status).toBe(409);
    await probe(false);
    for (let elapsed = 0; elapsed < SWITCH_BACK_MS; elapsed += 60_000) {
      await h.advance(60_000);
      await probe(true);
    }
    const early = await call('POST', '/v1/ops/vendors/email/switch-back', 'manager', { reason: 'x' });
    expect(early.status).toBe(409);
    await h.advance(60_000);
    await probe(true);
    const before = effects.length;
    const back = await call('POST', '/v1/ops/vendors/email/switch-back', 'manager', { reason: 'primary healthy' });
    expect(back.status).toBe(200);
    expect(back.body.active_adapter).toBe('alpha');
    expect(h.events.ofType('vendor.switched_back').map((event) => event.data)).toEqual([
      { dependency: 'email', from_adapter: 'beta', to_adapter: 'alpha', switched_by: 'user_operator' },
    ]);
    const { db } = await database.ready();
    expect((await outboxEvents(db, 'ops.vendor.switched.v1')).map((event) => event.payload)).toEqual([
      {
        dependency: 'email',
        direction: 'failover',
        from_adapter: 'alpha',
        to_adapter: 'beta',
        switched_by: 'user_operator',
        reason: 'drill',
      },
      {
        dependency: 'email',
        direction: 'switch_back',
        from_adapter: 'beta',
        to_adapter: 'alpha',
        switched_by: 'user_operator',
        reason: 'primary healthy',
      },
    ]);
    expect(effects.slice(before).map((m) => [m.dependency, m.to, m.kind])).toEqual([['email', 'alpha', 'switch_back']]);
  });

  it('refuses when the primary is already active, or when `to` names another adapter', async () => {
    const { call } = await setup();
    expect((await call('POST', '/v1/ops/vendors/email/switch-back', 'manager', { reason: 'x' })).status).toBe(409);
    await call('POST', '/v1/ops/vendors/email/failover', 'manager', { reason: 'x' });
    expect(
      (await call('POST', '/v1/ops/vendors/email/switch-back', 'manager', { to: 'gamma', reason: 'x' })).status,
    ).toBe(422);
  });
});

describe('POST /v1/ops/vendors/{dependency}/prepare', () => {
  it("runs the engine's prepare with the operator's default credential, then marks it Ready", async () => {
    const { call, adapters } = await setup();
    const prepared = await call('POST', '/v1/ops/vendors/voice.outbound/prepare', 'manager', { reason: 'phase 3' });
    expect(prepared.status).toBe(200);
    expect(
      (prepared.body.adapters as Array<{ id: string; level: string }>).find((a) => a.id === 'ultravox')?.level,
    ).toBe('ready');
    const engine = adapters['voice.outbound']?.ultravox?.(undefined) as FakeVoiceEngine;
    expect(engine.prepared.map((credential) => credential.id)).toEqual(['env:ultravox']);
  });

  it('marks an adapter with nothing to create Ready, and refuses search.index, whose backfill is elsewhere', async () => {
    const { call } = await setup();
    const email = await call('POST', '/v1/ops/vendors/email/prepare', 'manager', { reason: 'x' });
    expect((email.body.adapters as Array<{ id: string; level: string }>).find((a) => a.id === 'gamma')?.level).toBe(
      'ready',
    );
    expect((await call('POST', '/v1/ops/vendors/search.index/prepare', 'manager', { reason: 'x' })).status).toBe(409);
  });

  it('refuses to mark an adapter Ready when its check fails, and leaves it Coded', async () => {
    const { call } = await setup();
    const refused = await call('POST', '/v1/ops/vendors/llm.jobs/prepare', 'manager', { reason: 'x' });
    expect(refused.status).toBe(409);
    expect(String(refused.body.detail)).toContain('no key configured');
    const items = (await call('GET', '/v1/ops/vendors', 'reader')).body.items as Listed[];
    expect(items.find((item) => item.dependency === 'llm.jobs')?.adapters[1]).toMatchObject({
      id: 'anthropic',
      level: 'coded',
    });
  });
});

describe('services not wired yet', () => {
  it('lists without W1-CRED or W1-EVT, and answers 500 when a switch needs the events sink', async () => {
    const { call } = await setup({ wired: false });
    expect((await call('GET', '/v1/ops/vendors', 'reader')).status).toBe(200);
    expect((await call('POST', '/v1/ops/vendors/email/failover', 'manager', { reason: 'x' })).status).toBe(500);
  });
});
