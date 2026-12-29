// The API checks against the contracts' fakes: which adapters are checked, with which credential, the
// sample each records, timeouts, and three failed checks a minute apart opening the platform
// account's breaker in a FakeHealthRecorder.

import { BREAKER_RULE, type CredentialResolver, SYNTHETIC_PROBES } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeCarrier,
  FakeCredentialResolver,
  FakeHealthRecorder,
  FakeMailer,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { describe, expect, it } from '@devresponse/voice-testing';
import { runApiChecks } from '../src/index.ts';
import { memoryLogger, silentLogger, testClock } from './helpers.ts';

const DEFAULT = { kind: 'default' } as const;

function world(
  options: { credentials?: CredentialResolver; emailLevels?: Record<string, 'live' | 'ready' | 'coded'> } = {},
) {
  const clock = testClock();
  const live = new FakeMailer({ id: 'primary' });
  const ready = new FakeMailer({ id: 'backup' });
  const coded = new FakeMailer({ id: 'spare' });
  const carrier = new FakeCarrier({ now: clock.now });
  const lookup = new FakeAdapterLookup({
    bindings: [
      fakeBinding('email', ['primary', 'backup', 'spare'], {
        levels: options.emailLevels ?? { primary: 'live', backup: 'ready', spare: 'coded' },
      }),
      fakeBinding('carrier', ['twilio']),
    ],
    adapters: {
      email: { primary: () => live, backup: () => ready, spare: () => coded },
      carrier: { twilio: () => carrier },
    },
    now: clock.now,
  });
  const health = new FakeHealthRecorder({ lookup, now: clock.now });
  const credentials = options.credentials ?? new FakeCredentialResolver({ now: clock.now });
  return { clock, live, ready, coded, carrier, lookup, health, credentials };
}

function run(
  w: ReturnType<typeof world>,
  extra: { timeoutMs?: number; logger?: ReturnType<typeof memoryLogger>['logger'] } = {},
) {
  return runApiChecks({
    lookup: w.lookup,
    health: w.health,
    credentials: w.credentials,
    now: w.clock.now,
    logger: extra.logger ?? silentLogger,
    ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
  });
}

describe('API checks', () => {
  it('check every Ready and Live adapter once and leave Coded ones alone', async () => {
    const w = world();
    const results = await run(w);
    expect(results.map((r) => [r.dependency, r.adapter, r.outcome])).toEqual([
      ['carrier', 'twilio', 'ok'],
      ['email', 'backup', 'ok'],
      ['email', 'primary', 'ok'],
    ]);
    expect([w.live.checkCount, w.ready.checkCount, w.coded.checkCount]).toEqual([1, 1, 0]);
  });

  it("check a carrier with the platform's default credential", async () => {
    const w = world();
    await run(w);
    const [request] = w.carrier.requests();
    expect(request?.method).toBe('check');
    expect(request?.credential.id).toBe('env:twilio');
  });

  it('record each outcome as a probe sample on the default account', async () => {
    const w = world();
    w.ready.failNext('auth', { method: 'check' });
    await run(w);
    const seen = w.health.samples.map((s) => [
      s.dependency,
      s.adapter,
      s.ok,
      s.ok ? null : s.failure,
      s.probe,
      s.account,
    ]);
    expect(seen.sort((a, b) => `${a[0]}/${a[1]}`.localeCompare(`${b[0]}/${b[1]}`))).toEqual([
      ['carrier', 'twilio', true, null, true, DEFAULT],
      ['email', 'backup', false, 'auth', true, DEFAULT],
      ['email', 'primary', true, null, true, DEFAULT],
    ]);
  });

  it('count a carrier failure by its kind', async () => {
    const w = world();
    w.carrier.failNext('check', 'rate_limited');
    const results = await run(w);
    expect(results.find((r) => r.dependency === 'carrier')?.outcome).toBe('rate_limited');
  });

  it('count a check that takes too long as a timeout', async () => {
    const w = world();
    const slow = { id: 'slow', check: () => new Promise<void>(() => {}) };
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', ['slow'])],
      adapters: { email: { slow: () => slow as never } },
      now: w.clock.now,
    });
    const results = await runApiChecks({
      lookup,
      health: w.health,
      credentials: w.credentials,
      now: w.clock.now,
      logger: silentLogger,
      timeoutMs: 20,
    });
    expect(results).toEqual([{ dependency: 'email', adapter: 'slow', outcome: 'timeout', latencyMs: 0 }]);
    expect(w.health.samples.map((s) => (s.ok ? null : s.failure))).toEqual(['timeout']);
  });

  it('run every check at once, so hanging adapters across dependencies all time out within about one timeout', async () => {
    const w = world();
    const hang = (id: string) => ({ id, vendor: 'twilio', check: () => new Promise<void>(() => {}) }) as never;
    const deps = ['email', 'embeddings', 'search.index', 'storage', 'payments', 'document.extraction'] as const;
    const lookup = new FakeAdapterLookup({
      bindings: deps.map((dependency) => fakeBinding(dependency, ['stuck'])),
      adapters: Object.fromEntries(deps.map((dependency) => [dependency, { stuck: () => hang('stuck') }])),
      now: w.clock.now,
    });
    const started = Date.now();
    const results = await runApiChecks({
      lookup,
      health: w.health,
      credentials: w.credentials,
      now: w.clock.now,
      logger: silentLogger,
      timeoutMs: 100,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(results.map((r) => [r.dependency, r.outcome])).toEqual(
      [...deps].sort().map((dependency) => [dependency, 'timeout']),
    );
    expect(w.health.samples).toHaveLength(deps.length);
  });

  it('count an error that is no vendor error as unavailable', async () => {
    const w = world();
    const broken = {
      id: 'broken',
      check: async () => {
        throw new Error('socket closed');
      },
    };
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', ['broken'])],
      adapters: { email: { broken: () => broken as never } },
      now: w.clock.now,
    });
    const results = await runApiChecks({
      lookup,
      health: w.health,
      credentials: w.credentials,
      now: w.clock.now,
      logger: silentLogger,
    });
    expect(results[0]?.outcome).toBe('unavailable');
  });

  it('skip a credentialed adapter when the platform has no default credential for its vendor, and say so', async () => {
    const resolver = new FakeCredentialResolver();
    const none: CredentialResolver = Object.assign(Object.create(resolver) as CredentialResolver, {
      byId: async () => null,
    });
    const w = world({ credentials: none });
    const { logger, lines } = memoryLogger();
    const results = await run(w, { logger });
    expect(results.find((r) => r.dependency === 'carrier')?.outcome).toBe('skipped');
    expect(w.carrier.requests()).toEqual([]);
    expect(w.health.samples.some((s) => s.dependency === 'carrier')).toBe(false);
    expect(lines.find((line) => line.msg === 'observability.api_check_no_credential')).toBeDefined();
  });

  it('skip a check whose credential read fails, with one line', async () => {
    const resolver = new FakeCredentialResolver();
    const broken: CredentialResolver = Object.assign(Object.create(resolver) as CredentialResolver, {
      byId: async () => {
        throw new Error('database gone');
      },
    });
    const w = world({ credentials: broken });
    const { logger, lines } = memoryLogger();
    const results = await run(w, { logger });
    expect(results.find((r) => r.dependency === 'carrier')?.outcome).toBe('skipped');
    expect(
      lines.filter((line) => String(line.msg).startsWith('observability.api_check_')).map((line) => line.msg),
    ).toEqual(['observability.api_check_credential_failed']);
  });

  it('skip dependencies with no binding', async () => {
    const w = world();
    const results = await run(w);
    expect(results.some((r) => r.dependency === 'search.index')).toBe(false);
  });

  it(`${BREAKER_RULE.FAILED_PROBES_IN_A_ROW} failed checks a minute apart open the platform account's breaker`, async () => {
    const w = world();
    const status = () => w.health.breakerStatus({ dependency: 'email', adapter: 'backup', account: DEFAULT });
    w.ready.failAlways('unavailable', { method: 'check' });
    for (let i = 0; i < BREAKER_RULE.FAILED_PROBES_IN_A_ROW - 1; i += 1) {
      await run(w);
      w.clock.advance(SYNTHETIC_PROBES.API_CHECK_INTERVAL_MS);
    }
    expect(status()).toBe('closed');
    await run(w);
    expect(status()).toBe('open');
  });
});
