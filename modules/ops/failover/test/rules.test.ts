// What failoverContract leaves to the implementation (7.3; brief W1-FAIL): the events and alerts of a
// switch, the breakers shared by every process, the capacity rule, one organization's failing account
// never moving the platform binding, concurrent failures switching once, and credential reports.

import {
  BREAKER_RULE,
  type Dependency,
  type HealthSample,
  type OrgId,
  VENDOR_SWITCHING,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { fakeBinding } from '@devresponse/voice-contracts/fakes';
import { createDatabase, inModule, type PlatformTransaction } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import type { SwitchMade } from '../src/alerts.ts';
import { headroomCapacityCheck } from '../src/capacity.ts';
import { createFailover } from '../src/failover.ts';
import {
  createHarness,
  type Harness,
  outboxEvents,
  seedFor,
  silentLogger,
  storedBinding,
  writeBinding,
} from './helpers.ts';

const database = useTestDatabase();
const ATTEMPTS = BREAKER_RULE.MIN_ATTEMPTS;
const OPEN_MS = BREAKER_RULE.OPEN_MS;
const ORG_A = 'org_rules_a';
const ORG_B = 'org_rules_b';

let harness: Harness | null = null;
afterEach(() => {
  harness?.dispose();
  harness = null;
});

async function start(bindings = [fakeBinding('email', ['alpha', 'beta', 'gamma'])]): Promise<Harness> {
  harness = await createHarness(database);
  const { db } = await database.ready();
  for (const binding of bindings) await writeBinding(db, binding);
  await harness.advance(0);
  await harness.lookup.refresh();
  return harness;
}

/** One piece of new work whose vendor call ends as `outcome`; resolves to the adapter it ran on, or null. */
async function attempt(
  h: Harness,
  dependency: Dependency,
  outcome: 'ok' | VendorFailureKind,
  orgId?: OrgId,
): Promise<string | null> {
  let ran: string | null = null;
  try {
    await h.failover.withFailover(
      dependency,
      async (adapter) => {
        ran = adapter.id;
        if (outcome !== 'ok')
          throw new VendorError({ kind: outcome, adapter: adapter.id, message: `rules ${outcome}` });
      },
      orgId === undefined ? {} : { orgId },
    );
  } catch {
    // The outcome is read from `ran` and the stored state.
  }
  return ran;
}

function probe(
  h: Harness,
  adapter: string,
  outcome: 'ok' | VendorFailureKind,
  dependency: Dependency = 'email',
): HealthSample {
  const base = {
    dependency,
    adapter,
    account: { kind: 'default' as const },
    latencyMs: 1,
    probe: true,
    at: h.clock.now(),
  };
  return outcome === 'ok' ? { ...base, ok: true } : { ...base, ok: false, failure: outcome };
}

describe('the automatic switch (7.3)', () => {
  it('emits vendor.failover, switched by auto, and tells the alerts what it did', async () => {
    const h = await start();
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    const events = h.events.ofType('vendor.failover');
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toEqual({
      dependency: 'email',
      from_adapter: 'alpha',
      to_adapter: 'beta',
      switched_by: 'auto',
    });
    expect(events[0]?.org_id).toBeNull();
    expect(h.alerts.openings).toHaveLength(1);
    expect(h.alerts.decisions).toMatchObject([{ dependency: 'email', from: 'alpha', to: 'beta', outcome: 'switched' }]);
    const { db } = await database.ready();
    expect(await storedBinding(db, 'email')).toMatchObject({ active: 'beta', switchedBy: 'auto' });
    const switched = await outboxEvents(db, 'ops.vendor.switched.v1');
    expect(switched).toHaveLength(1);
    expect(switched[0]).toMatchObject({
      aggregate_id: 'email',
      payload: {
        dependency: 'email',
        direction: 'failover',
        from_adapter: 'alpha',
        to_adapter: 'beta',
        switched_by: 'auto',
      },
    });
  });

  it('skips a Ready fallback whose own platform breaker is open, and goes to the next one', async () => {
    const h = await start([fakeBinding('email', ['alpha', 'beta', 'gamma'])]);
    for (let i = 0; i < BREAKER_RULE.FAILED_PROBES_IN_A_ROW; i += 1)
      await h.failover.record(probe(h, 'beta', 'unavailable'));
    expect(await h.failover.platformBreakerStatus('email', 'beta')).toBe('open');
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    const { db } = await database.ready();
    expect((await storedBinding(db, 'email')).active).toBe('gamma');
  });

  it('pages the operator, by the alerts, when it cannot move: manual mode, no Ready adapter, no capacity', async () => {
    const h = await start([
      fakeBinding('email', ['alpha', 'beta'], { mode: 'manual' }),
      fakeBinding('llm.jobs', ['openai', 'anthropic'], { levels: { anthropic: 'coded' } }),
      fakeBinding('voice.outbound', ['gpt-live', 'ultravox']),
    ]);
    h.capacity.fits = false;
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'llm.jobs', 'timeout');
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'voice.outbound', 'unavailable');
    expect(h.alerts.decisions.map((decision) => [decision.dependency, decision.outcome, decision.to])).toEqual([
      ['email', 'manual_mode', null],
      ['llm.jobs', 'no_ready_adapter', null],
      ['voice.outbound', 'no_capacity', null],
    ]);
    expect(h.events.ofType('vendor.failover')).toHaveLength(0);
  });

  it("hands search.index back to Postgres wherever it stands in 7.1's order, never to the next external index (contracts Q246)", async () => {
    const h = await start([
      fakeBinding('search.index', ['postgres', 'turbopuffer', 'kosha'], { active: 'turbopuffer' }),
    ]);
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'search.index', 'unavailable');
    const { db } = await database.ready();
    expect((await storedBinding(db, 'search.index')).active).toBe('postgres');
    expect(h.alerts.decisions.map((decision) => [decision.outcome, decision.to])).toEqual([['switched', 'postgres']]);
  });

  it('switches once when many failures arrive at the same time', async () => {
    const h = await start();
    await Promise.all(Array.from({ length: 3 * ATTEMPTS }, () => attempt(h, 'email', 'unavailable')));
    expect(h.events.ofType('vendor.failover')).toHaveLength(1);
    const { db } = await database.ready();
    expect((await storedBinding(db, 'email')).active).toBe('beta');
  });

  it('never switches back by itself, even after the primary passes its probes for longer than 15 minutes', async () => {
    const h = await start();
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    await h.advance(OPEN_MS);
    for (let elapsed = 0; elapsed <= VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS; elapsed += 60_000) {
      await h.failover.record(probe(h, 'alpha', 'ok'));
      await h.advance(60_000);
    }
    const { db } = await database.ready();
    expect((await storedBinding(db, 'email')).active).toBe('beta');
    expect(h.events.ofType('vendor.switched_back')).toHaveLength(0);
  });
});

describe('a switch that fails (review of PR 27, item 1)', () => {
  it('still opens the breaker, keeps the binding and pages the operator when the capacity check throws', async () => {
    harness = await createHarness(database, {
      capacity: async () => {
        throw new Error('calls at once unknown');
      },
    });
    const h = harness;
    const { db } = await database.ready();
    await writeBinding(db, fakeBinding('email', ['alpha', 'beta']));
    await h.lookup.refresh();
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    expect(await h.failover.platformBreakerStatus('email', 'alpha')).toBe('open');
    expect((await storedBinding(db, 'email')).active).toBe('alpha');
    expect(h.alerts.decisions).toMatchObject([{ outcome: 'switch_failed', to: null, error: 'calls at once unknown' }]);
    expect(await attempt(h, 'email', 'ok')).toBeNull();
  });

  it('keeps the sample and the opening when the capacity check fails in the database as another module', async () => {
    harness = await createHarness(database, {
      capacity: async ({ tx }) => {
        await inModule(tx, 'calls', (trx) => sql`select no_such_column from calls.calls`.execute(trx));
        return true;
      },
    });
    const h = harness;
    const { db } = await database.ready();
    await writeBinding(db, fakeBinding('email', ['alpha', 'beta']));
    await h.lookup.refresh();
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    expect(await h.failover.platformBreakerStatus('email', 'alpha')).toBe('open');
    expect((await storedBinding(db, 'email')).active).toBe('alpha');
    expect(h.alerts.decisions).toMatchObject([{ outcome: 'switch_failed', to: null }]);
    expect(await outboxEvents(db, 'ops.vendor.switched.v1')).toHaveLength(0);
  });

  it('opens and switches once on a pool of 2 when many failures arrive together and the capacity check reads the database', async () => {
    const { url } = await database.ready();
    const small = createDatabase({ connectionString: url, max: 2 });
    try {
      harness = await createHarness(database, {
        db: small,
        capacity: async ({ tx }) => {
          await inModule(tx, 'calls', (trx) => sql`select 1`.execute(trx));
          return true;
        },
      });
      const h = harness;
      await writeBinding(small, fakeBinding('email', ['alpha', 'beta']));
      await h.lookup.refresh();
      await Promise.all(Array.from({ length: 3 * ATTEMPTS }, () => attempt(h, 'email', 'unavailable')));
      expect(h.events.ofType('vendor.failover')).toHaveLength(1);
      expect((await storedBinding(small, 'email')).active).toBe('beta');
    } finally {
      harness?.dispose();
      harness = null;
      await small.destroy();
    }
  });
});

describe('switch effects (7.3 "What switching on a fallback does")', () => {
  it('runs the effect once after an automatic switch commits, and pages when it fails, keeping the switch', async () => {
    const made: SwitchMade[] = [];
    harness = await createHarness(database, {
      effects: {
        email: async (m) => {
          made.push(m);
          throw new Error('reorder failed');
        },
      },
    });
    const h = harness;
    const { db } = await database.ready();
    await writeBinding(db, fakeBinding('email', ['alpha', 'beta']));
    await h.lookup.refresh();
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    expect(made).toMatchObject([{ dependency: 'email', from: 'alpha', to: 'beta', by: 'auto', kind: 'automatic' }]);
    expect((await storedBinding(db, 'email')).active).toBe('beta');
    expect(h.alerts.effectFailures).toEqual([['email', 'reorder failed']]);
  });
});

describe('breakers shared by every process (7.3)', () => {
  it("refuses work in a second process while the first process's breaker is open", async () => {
    const h = await start([fakeBinding('email', ['alpha', 'beta'], { mode: 'manual' })]);
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    const { db } = await database.ready();
    const second = createFailover({
      db,
      lookup: h.lookup,
      credentials: h.credentials,
      events: h.events,
      capacity: async () => true,
      logger: silentLogger,
      now: h.clock.now,
    });
    const error = await second.withFailover('email', async () => 'sent').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VendorError);
    expect(error).toMatchObject({ kind: 'unavailable', adapter: 'alpha' });
  });

  it("counts probes recorded by another process toward the same breaker (W1-OPS's probes)", async () => {
    const h = await start([fakeBinding('email', ['alpha', 'beta'], { mode: 'manual' })]);
    const { db } = await database.ready();
    const prober = createFailover({
      db,
      lookup: h.lookup,
      credentials: h.credentials,
      events: h.events,
      capacity: async () => true,
      now: h.clock.now,
    });
    for (let i = 0; i < BREAKER_RULE.FAILED_PROBES_IN_A_ROW; i += 1)
      await prober.record(probe(h, 'alpha', 'unavailable'));
    expect(await attempt(h, 'email', 'ok')).toBeNull();
  });
});

describe('organization accounts (7.3 "Breakers per account", 7.5)', () => {
  it("never moves the platform binding, emits no switch and pages no operator when one organization's account fails", async () => {
    const h = await start([fakeBinding('voice.outbound', ['gpt-live', 'ultravox'])]);
    const credential = h.credentials.save(seedFor(ORG_A, 'openai'));
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'voice.outbound', 'unavailable', ORG_A);
    await attempt(h, 'voice.outbound', 'quota', ORG_A);
    expect(await h.failover.orgAccountOpen(credential.id)).toBe(true);
    const { db } = await database.ready();
    expect(await storedBinding(db, 'voice.outbound')).toMatchObject({ active: 'gpt-live', switchedBy: null });
    expect(h.events.ofType('vendor.failover')).toHaveLength(0);
    expect(h.alerts.decisions).toHaveLength(0);
    expect(h.alerts.openings.map((opening) => opening.account)).toEqual([
      { kind: 'org', orgId: ORG_A, credentialId: credential.id },
    ]);
    expect(await attempt(h, 'voice.outbound', 'ok', ORG_B)).toBe('gpt-live');
    expect(await h.failover.platformBreakerStatus('voice.outbound', 'gpt-live')).toBe('closed');
  });

  it("keeps two organizations' accounts apart", async () => {
    const h = await start([fakeBinding('voice.outbound', ['gpt-live', 'ultravox'])]);
    const a = h.credentials.save(seedFor(ORG_A, 'openai'));
    const b = h.credentials.save(seedFor(ORG_B, 'openai'));
    await attempt(h, 'voice.outbound', 'quota', ORG_A);
    expect(await h.failover.orgAccountOpen(a.id)).toBe(true);
    expect(await h.failover.orgAccountOpen(b.id)).toBe(false);
  });

  it("reports a refused credential or an exhausted quota on an organization's own account to W1-CRED", async () => {
    const reports: Array<[string, string, number | undefined]> = [];
    harness = await createHarness(database, {
      credentialFailures: {
        reportFailure: async (id, kind, _reason, version) => void reports.push([id, kind, version]),
      },
    });
    const h = harness;
    const { db } = await database.ready();
    await writeBinding(db, fakeBinding('voice.outbound', ['gpt-live', 'ultravox']));
    await h.lookup.refresh();
    const credential = h.credentials.save(seedFor(ORG_A, 'openai'));
    await attempt(h, 'voice.outbound', 'auth', ORG_A);
    await attempt(h, 'voice.outbound', 'unavailable', ORG_A);
    await attempt(h, 'voice.outbound', 'auth');
    expect(reports).toEqual([[credential.id, 'auth', credential.version]]);
  });

  it('reports the version the work ran on, so a refusal of a replaced key is told apart (contracts Q248)', async () => {
    const reports: Array<[string, string, number | undefined]> = [];
    harness = await createHarness(database, {
      credentialFailures: {
        reportFailure: async (id, kind, _reason, version) => void reports.push([id, kind, version]),
      },
    });
    const h = harness;
    const { db } = await database.ready();
    await writeBinding(db, fakeBinding('voice.outbound', ['gpt-live', 'ultravox']));
    await h.lookup.refresh();
    const first = h.credentials.save(seedFor(ORG_A, 'openai'));
    await attempt(h, 'voice.outbound', 'auth', ORG_A);
    const second = h.credentials.save(seedFor(ORG_A, 'openai'));
    expect(second.version).toBeGreaterThan(first.version);
    await attempt(h, 'voice.outbound', 'auth', ORG_A);
    expect(reports).toEqual([
      [first.id, 'auth', first.version],
      [second.id, 'auth', second.version],
    ]);
  });
});

describe('withFailover (10.6)', () => {
  it('frees the probe place when the work fails with its own error, so the next call probes', async () => {
    const h = await start([fakeBinding('email', ['alpha', 'beta'], { mode: 'manual' })]);
    for (let i = 0; i < ATTEMPTS; i += 1) await attempt(h, 'email', 'unavailable');
    await h.advance(OPEN_MS);
    const bug = new Error('a bug in the work');
    expect(
      await h.failover
        .withFailover('email', async () => {
          throw bug;
        })
        .catch((caught: unknown) => caught),
    ).toBe(bug);
    expect(await attempt(h, 'email', 'ok')).toBe('alpha');
    expect(await h.failover.platformBreakerStatus('email', 'alpha')).toBe('closed');
  });
});

describe('headroomCapacityCheck (7.3, 13.2)', () => {
  // The check reads nothing through the transaction here.
  const question = {
    dependency: 'voice.inbound' as const,
    from: 'gpt-live',
    to: 'ultravox',
    tx: {} as PlatformTransaction,
  };

  it('fits at most the limit less 20% headroom', async () => {
    const check = (calls: number) => headroomCapacityCheck({ callsAtOnce: async () => calls, limitOf: () => 50 });
    expect(await check(40)(question)).toBe(true);
    expect(await check(41)(question)).toBe(false);
  });

  it('always fits a fallback with no known limit, and never one whose limit is zero', async () => {
    expect(await headroomCapacityCheck({ callsAtOnce: async () => 10_000, limitOf: () => null })(question)).toBe(true);
    expect(await headroomCapacityCheck({ callsAtOnce: async () => 0, limitOf: () => 0 })(question)).toBe(false);
  });
});
