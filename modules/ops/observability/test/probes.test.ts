// Synthetic probe calls against the contracts' FakeCarrier, with `calls.calls` and `calls.turns` rows written
// for the test organization: a pass, each check failing first, the health samples each records, three
// failed probes in a row opening the platform account's breaker in a FakeHealthRecorder, the page
// after two failed in a row, and GET /v1/ops/probes.

import { createApiApp, KitTokenError, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import { BREAKER_RULE, type Carrier, type KitCaller, SYNTHETIC_PROBES } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeCarrier,
  FakeHealthRecorder,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import {
  createEvaluator,
  PROBE_SCRIPT,
  type ProbeTarget,
  pageSubject,
  probeTarget,
  routes,
  runProbe,
} from '../src/index.ts';
import { platform } from '../src/tables.ts';
import { fakeWorld, PAGE_TO, settings, silentLogger, testClock } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_probe';
const AGENT = 'agt_probe';
// Fictional numbers only (+1 NPA 555 01xx).
const TARGET: ProbeTarget = { orgId: ORG, from: '+15145550101', to: '+15145550102', passphrase: 'blue harbour seven' };
const SECOND_MS = 1_000;
const DEFAULT = { kind: 'default' } as const;

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG);
  await withOrg(database.db, ORG, (tx) =>
    inModule(tx, 'core', (q) =>
      q.insertInto('core.agents').values({ id: AGENT, org_id: ORG, name: 'Probe desk' }).execute(),
    ),
  );
});

afterEach(async () => {
  await withOrg(database.db, ORG, (tx) => inModule(tx, 'calls', (q) => q.deleteFrom('calls.calls').execute()));
  await platform(database.db, async (q) => {
    await q.deleteFrom('ops.probes').execute();
    await q.deleteFrom('ops.alerts').execute();
    await q.deleteFrom('ops.alert_evaluator').execute();
  });
});

interface Turn {
  speaker: 'agent' | 'caller';
  text: string;
  atMs: number;
}

interface Scenario {
  /** What the carrier reports once the call is over; null: it never ends. */
  status: 'completed' | 'busy' | 'no_answer' | 'failed' | 'canceled' | null;
  /** The calls rows Voice wrote: none, one, or two. */
  calls?: number;
  turns?: Turn[];
  /** When Voice recorded the end, from the carrier's: null for never. Default: at once. */
  endedAfterMs?: number | null;
  /** The carrier refuses to place it. */
  refuse?: boolean;
}

const GOOD: Turn[] = [
  { speaker: 'agent', text: 'Hello, you reached the probe desk. How can I help?', atMs: 900 },
  { speaker: 'caller', text: 'What is the probe passphrase?', atMs: 9_000 },
  { speaker: 'agent', text: 'The passphrase is Blue Harbour, seven.', atMs: 11_500 },
];

async function world() {
  const clock = testClock();
  const carrier = new FakeCarrier({ now: clock.now });
  await carrier.holdNumber(TARGET.from);
  const engine = new FakeVoiceEngine({ engine: 'gpt-live' });
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('carrier', ['twilio']), fakeBinding('voice.inbound', ['gpt-live'])],
    adapters: { carrier: { twilio: () => carrier }, 'voice.inbound': { 'gpt-live': () => engine } },
    now: clock.now,
  });
  const health = new FakeHealthRecorder({ lookup, now: clock.now });
  return { clock, carrier, lookup, health };
}

async function writeCalls(scenario: Scenario, placedAt: Date, carrierEnd: Date) {
  const count = scenario.calls ?? 1;
  const endedAfter = scenario.endedAfterMs === undefined ? 0 : scenario.endedAfterMs;
  await withOrg(database.db, ORG, async (tx) => {
    for (let i = 0; i < count; i += 1) {
      const id = `call_probe_${placedAt.getTime()}_${i}`;
      await inModule(tx, 'calls', (q) =>
        q
          .insertInto('calls.calls')
          .values({
            id,
            org_id: ORG,
            agent_id: AGENT,
            direction: 'inbound',
            from_number: TARGET.from,
            to_number: TARGET.to,
            engine: 'gpt-live',
            status: 'ended',
            started_at: new Date(placedAt.getTime() + 3 * SECOND_MS),
            ended_at: endedAfter === null ? null : new Date(carrierEnd.getTime() + endedAfter),
          } as never)
          .execute(),
      );
      const turns = scenario.turns ?? GOOD;
      if (turns.length > 0) {
        await inModule(tx, 'calls', (q) =>
          q
            .insertInto('calls.turns')
            .values(
              turns.map((turn, seq) => ({
                org_id: ORG,
                call_id: id,
                seq,
                speaker: turn.speaker,
                text: turn.text,
                at_ms: turn.atMs,
              })),
            )
            .execute(),
        );
      }
    }
  });
}

/** Runs one probe through the scenario: the carrier settles it at the first wait, and Voice's rows are written. */
async function probe(w: Awaited<ReturnType<typeof world>>, scenario: Scenario, carrier: Carrier = w.carrier) {
  if (scenario.refuse === true) w.carrier.failNext('placeProbeCall', 'unavailable');
  const placedAt = w.clock.now();
  let settled = false;
  const lookup =
    carrier === w.carrier
      ? w.lookup
      : new FakeAdapterLookup({
          bindings: [fakeBinding('carrier', ['twilio']), fakeBinding('voice.inbound', ['gpt-live'])],
          adapters: {
            carrier: { twilio: () => carrier },
            'voice.inbound': { 'gpt-live': () => new FakeVoiceEngine() },
          },
          now: w.clock.now,
        });
  const result = await runProbe(
    {
      db: database.db,
      lookup,
      health: w.health,
      now: w.clock.now,
      logger: silentLogger,
      sleep: async (ms) => {
        w.clock.advance(ms);
        if (settled || scenario.status === null) return;
        settled = true;
        const [call] = w.carrier.probeCalls().slice(-1);
        if (call === undefined) return;
        w.clock.advance(30 * SECOND_MS);
        w.carrier.settleProbeCall({ carrierCallId: call.carrierCallId, status: scenario.status, durationSeconds: 30 });
        if (scenario.status === 'completed') await writeCalls(scenario, placedAt, w.clock.now());
      },
    },
    TARGET,
  );
  // The next probe, 5 minutes later.
  w.clock.advance(SYNTHETIC_PROBES.LIVE_PATH_INTERVAL_MS);
  return result;
}

describe('a probe call', () => {
  it('places the script on the active carrier from the test number to the test organization', async () => {
    const w = await world();
    await probe(w, { status: 'completed' });
    const [call] = w.carrier.probeCalls();
    expect(call).toMatchObject({ from: TARGET.from, to: TARGET.to, ringSeconds: PROBE_SCRIPT.RING_SECONDS });
    expect(call?.script).toEqual([
      { kind: 'pause', seconds: PROBE_SCRIPT.GREETING_PAUSE_SECONDS },
      { kind: 'say', text: PROBE_SCRIPT.QUESTION, language: 'en' },
      { kind: 'pause', seconds: PROBE_SCRIPT.ANSWER_PAUSE_SECONDS },
      { kind: 'say', text: PROBE_SCRIPT.GOODBYE, language: 'en' },
    ]);
  });

  it('passes with the greeting, the passphrase and the hang-up, and records a passing sample on both', async () => {
    const w = await world();
    const result = await probe(w, { status: 'completed' });
    expect(result).toMatchObject({ ok: true, failure: null, latencyMs: 900, engine: 'gpt-live', carrier: 'twilio' });
    expect(result?.callId).toMatch(/^call_probe_/);
    expect(w.health.samples.map((s) => [s.dependency, s.adapter, s.ok, s.probe, s.account])).toEqual([
      ['carrier', 'twilio', true, true, DEFAULT],
      ['voice.inbound', 'gpt-live', true, true, DEFAULT],
    ]);
  });

  const failing: Array<[string, Scenario, string, 'carrier' | 'voice.inbound']> = [
    ['the carrier refuses to place it', { status: 'completed', refuse: true }, 'not_placed', 'carrier'],
    ['nobody answers', { status: 'no_answer' }, 'not_answered', 'carrier'],
    ['the line is busy', { status: 'busy' }, 'not_answered', 'carrier'],
    ['it never ends', { status: null }, 'not_ended', 'carrier'],
    ['Voice recorded no call', { status: 'completed', calls: 0 }, 'no_call', 'voice.inbound'],
    ['two calls match, not one', { status: 'completed', calls: 2 }, 'no_call', 'voice.inbound'],
    [
      'the agent never greeted',
      { status: 'completed', turns: [GOOD[1] as Turn, GOOD[2] as Turn] },
      'no_greeting',
      'voice.inbound',
    ],
    [
      'the answer lacks the passphrase',
      {
        status: 'completed',
        turns: [GOOD[0] as Turn, GOOD[1] as Turn, { speaker: 'agent', text: 'I am not sure, sorry.', atMs: 12_000 }],
      },
      'no_tool_answer',
      'voice.inbound',
    ],
    [
      'the passphrase only before the question',
      {
        status: 'completed',
        turns: [{ speaker: 'agent', text: 'Blue harbour seven, hello.', atMs: 700 }, GOOD[1] as Turn],
      },
      'no_tool_answer',
      'voice.inbound',
    ],
    ['Voice never recorded the end', { status: 'completed', endedAfterMs: null }, 'no_hangup', 'voice.inbound'],
    [
      'Voice recorded the end too late',
      { status: 'completed', endedAfterMs: PROBE_SCRIPT.HANGUP_TOLERANCE_MS + SECOND_MS },
      'no_hangup',
      'voice.inbound',
    ],
  ];

  for (const [name, scenario, failure, dependency] of failing) {
    it(`fails as ${failure} when ${name}, with a failed sample on the ${dependency}`, async () => {
      const w = await world();
      const result = await probe(w, scenario);
      expect(result).toMatchObject({ ok: false, failure });
      expect(w.health.samples).toHaveLength(1);
      expect(w.health.samples[0]).toMatchObject({ dependency, ok: false, probe: true, account: DEFAULT });
      if (failure === 'not_ended') expect(w.carrier.probeCalls()[0]?.status).toBe('canceled');
    });
  }

  it('is off when the carrier cannot place probe calls, or a setting is unset', async () => {
    const w = await world();
    const without = new Proxy(w.carrier, {
      get: (target, key) =>
        key === 'placeProbeCall' || key === 'probeCallStatus' ? undefined : Reflect.get(target, key, target),
    }) as Carrier;
    expect(await probe(w, { status: 'completed' }, without)).toBeNull();
    expect(
      probeTarget(settings({ OBSERVABILITY_PROBE_ORG_ID: ORG, OBSERVABILITY_PROBE_FROM: TARGET.from })),
    ).toBeNull();
    expect(
      probeTarget(
        settings({
          OBSERVABILITY_PROBE_ORG_ID: ORG,
          OBSERVABILITY_PROBE_FROM: TARGET.from,
          OBSERVABILITY_PROBE_TO: TARGET.to,
          OBSERVABILITY_PROBE_PASSPHRASE: TARGET.passphrase,
        }),
      ),
    ).toEqual(TARGET);
  });
});

describe('failed probes and the breaker', () => {
  it(`${BREAKER_RULE.FAILED_PROBES_IN_A_ROW} failed probes in a row open the platform account's breaker; a pass between starts again`, async () => {
    const w = await world();
    const status = () => w.health.breakerStatus({ dependency: 'voice.inbound', adapter: 'gpt-live', account: DEFAULT });
    await probe(w, { status: 'completed', calls: 0 });
    await probe(w, { status: 'completed', calls: 0 });
    await probe(w, { status: 'completed' });
    await probe(w, { status: 'completed', calls: 0 });
    await probe(w, { status: 'completed', calls: 0 });
    expect(status()).toBe('closed');
    await probe(w, { status: 'completed', calls: 0 });
    expect(w.health.openings).toHaveLength(1);
    expect(w.health.openings[0]).toMatchObject({ dependency: 'voice.inbound', adapter: 'gpt-live', account: DEFAULT });
  });

  it('three probes the carrier never answers open the carrier breaker', async () => {
    const w = await world();
    for (let i = 0; i < BREAKER_RULE.FAILED_PROBES_IN_A_ROW; i += 1) await probe(w, { status: 'no_answer' });
    expect(w.health.openings.map((o) => [o.dependency, o.adapter])).toEqual([['carrier', 'twilio']]);
  });
});

describe('the probe page', () => {
  it(`pages after ${SYNTHETIC_PROBES.FAILURES_IN_A_ROW_TO_PAGE} failed in a row on one engine and carrier, and resolves after a pass`, async () => {
    const w = await world();
    const pages = fakeWorld(database.db, w.clock.now);
    const evaluator = createEvaluator({
      services: pages.services,
      settings: settings({ OBSERVABILITY_PAGE_EMAILS: PAGE_TO, OBSERVABILITY_SWITCHES_OFF: [] }),
      rules: (await import('../src/index.ts')).PAGE_RULES.filter((rule) => rule.name === 'probe_failed'),
    });
    await probe(w, { status: 'completed', calls: 0 });
    expect((await evaluator.runOnce()).firing).toEqual([]);
    await probe(w, { status: 'no_answer' });
    expect((await evaluator.runOnce()).firing).toEqual(['probe:gpt-live:twilio']);
    expect(pages.mails().map((mail) => mail.subject)).toEqual([pageSubject('probe:gpt-live:twilio')]);
    expect(pages.mails()[0]?.text).toContain('docs/runbooks/probe-failed.md');
    await probe(w, { status: 'completed' });
    expect((await evaluator.runOnce()).firing).toEqual([]);
    w.clock.advance(5 * 60_000);
    await evaluator.runOnce();
    expect(pages.mails().map((mail) => mail.text.split(' ')[0])).toEqual(['FIRING', 'RESOLVED']);
  });
});

describe('GET /v1/ops/probes', () => {
  const reader: KitCaller = {
    userId: 'user_operator',
    orgId: 'org_devresponse',
    permissions: ['voice.ops.read'],
    source: { kind: 'api_key', id: 'key_operator' },
    tokenId: 'tok_operator',
    issuedAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 3_600_000),
  };
  const verifier: KitTokenVerifier = {
    verify: async (token) => {
      if (token !== 'reader') throw new KitTokenError('bad_signature', 'unknown test token');
      return reader;
    },
  };

  it('lists the probe calls of the last 24 hours, newest first', async () => {
    const w = await world();
    await probe(w, { status: 'completed' });
    w.clock.advance(24 * 3_600_000);
    await probe(w, { status: 'no_answer' });
    await probe(w, { status: 'completed', calls: 0 });
    const services = fakeWorld(database.db, w.clock.now).services;
    const { app } = createApiApp({ verifier, routers: [routes], services, logger: silentLogger });
    const response = await app.fetch(
      new Request('http://voice.test/v1/ops/probes', { headers: { authorization: 'Bearer reader' } }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: Array<Record<string, unknown>> };
    expect(body.results.map((r) => [r.engine, r.carrier, r.ok, r.failure, r.latency_ms])).toEqual([
      ['gpt-live', 'twilio', false, 'no_call', null],
      ['gpt-live', 'twilio', false, 'not_answered', null],
    ]);
    expect(Date.parse(String(body.results[0]?.at))).toBeGreaterThan(Date.parse(String(body.results[1]?.at)));
  });
});
