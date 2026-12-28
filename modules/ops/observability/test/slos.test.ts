// The SLOs of 13.4 from the metric store, table-driven from data points recorded through core's
// helpers with the SDK registered and flushed, and GET /v1/ops/slos through the API kit's app.

import { createApiApp, KitTokenError, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  type AdapterLookup,
  type InboundAnsweredBy,
  type KitCaller,
  METRICS,
  SLOS,
} from '@devresponse/voice-contracts';
import { countMetric, createLogger, recordDuration } from '@devresponse/voice-core';
import { FakeNotifications, platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { currentSlos, monthStart, routes, type SloReport, startTelemetry, type Telemetry } from '../src/index.ts';
import type { ObservabilityTables } from '../src/tables.ts';

const database = useTestDatabase();
const silent = createLogger({ write: () => {} });

let telemetry: Telemetry | null = null;
afterEach(async () => {
  await telemetry?.stop();
  telemetry = null;
  await withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx).deleteFrom('observability_metric_points').execute(),
  );
});

async function record(work: () => void): Promise<void> {
  await database.ready();
  telemetry = startTelemetry({
    role: 'edge',
    version: 'test',
    logger: silent,
    db: database.db,
    exportIntervalMs: 3_600_000,
    source: {},
  });
  work();
  await telemetry.flush();
}

function times(n: number, fn: () => void) {
  for (let i = 0; i < n; i += 1) fn();
}

function calls(counts: Partial<Record<InboundAnsweredBy, number>>) {
  for (const [answeredBy, n] of Object.entries(counts)) {
    times(n ?? 0, () => countMetric(METRICS.INBOUND_CALLS, { answered_by: answeredBy as InboundAnsweredBy }));
  }
}

const byName = (reports: SloReport[]) => Object.fromEntries(reports.map((report) => [report.name, report]));

interface Case {
  name: string;
  record: () => void;
  expect: Record<string, { actual: number | null; budget: number | null; counted?: number }>;
}

const CASES: Case[] = [
  {
    name: 'nothing counted: every SLO is null',
    record: () => {},
    expect: Object.fromEntries(SLOS.map((slo) => [slo.name, { actual: null, budget: null, counted: 0 }])),
  },
  {
    name: 'calls the safety net took count as answered; caller_left and safety_net_limits count in neither',
    record: () => calls({ agent: 996, safety_net: 2, nobody: 2, caller_left: 7, safety_net_limits: 4 }),
    expect: {
      // 998 good of 1000: 2 bad against a budget of 1.
      inbound_answered: { actual: 0.998, budget: 0, counted: 1000 },
      // 996 good of 1000: 4 bad against a budget of 5.
      inbound_answered_by_agent: { actual: 0.996, budget: 0.2, counted: 1000 },
    },
  },
  {
    name: 'a perfect month leaves the whole budget',
    record: () => calls({ agent: 50 }),
    expect: {
      inbound_answered: { actual: 1, budget: 1, counted: 50 },
      inbound_answered_by_agent: { actual: 1, budget: 1, counted: 50 },
    },
  },
  {
    name: 'call setup counts accepted calls only, at or under 300 ms as good',
    record: () => {
      times(36, () => recordDuration(METRICS.CALL_SETUP_DURATION, 120, { outcome: 'accepted' }));
      times(2, () => recordDuration(METRICS.CALL_SETUP_DURATION, 300, { outcome: 'accepted' }));
      times(2, () => recordDuration(METRICS.CALL_SETUP_DURATION, 301, { outcome: 'accepted' }));
      times(9, () => recordDuration(METRICS.CALL_SETUP_DURATION, 5_000, { outcome: 'rejected' }));
      times(9, () => recordDuration(METRICS.CALL_SETUP_DURATION, 5_000, { outcome: 'failed' }));
    },
    // 38 good of 40: 2 bad against a budget of 2.
    expect: { call_setup_accepted: { actual: 0.95, budget: 0, counted: 40 } },
  },
  {
    name: 'tool answers count results and errors alike; the threshold is good',
    record: () => {
      times(30, () => recordDuration(METRICS.TOOL_DURATION, 800, { tool: 'searchKnowledge', outcome: 'ok' }));
      times(9, () => recordDuration(METRICS.TOOL_DURATION, 40, { tool: 'takeMessage', outcome: 'error' }));
      times(1, () => recordDuration(METRICS.TOOL_DURATION, 801, { tool: 'takeMessage', outcome: 'ok' }));
    },
    // 39 good of 40: 1 bad against a budget of 2.
    expect: { tool_answer: { actual: 0.975, budget: 0.5, counted: 40 } },
  },
  {
    name: 'first agent audio across engines, and a budget spent past nothing stays at 0',
    record: () => {
      times(5, () => recordDuration(METRICS.FIRST_AGENT_AUDIO, 1_400, { engine: 'gpt-live' }));
      times(5, () => recordDuration(METRICS.FIRST_AGENT_AUDIO, 1_600, { engine: 'ultravox' }));
    },
    expect: { first_agent_audio: { actual: 0.5, budget: 0, counted: 10 } },
  },
  {
    name: 'stream lag on both streams',
    record: () => {
      times(19, () => recordDuration(METRICS.EVENTS_STREAM_LAG, 10, { stream: 'org' }));
      times(1, () => recordDuration(METRICS.EVENTS_STREAM_LAG, 2_500, { stream: 'ops' }));
    },
    expect: { events_stream_lag: { actual: 0.95, budget: 0, counted: 20 } },
  },
];

describe('the SLOs from the metric store', () => {
  for (const one of CASES) {
    it(one.name, async () => {
      await record(one.record);
      const reports = byName(await currentSlos(database.db, new Date()));
      expect(Object.keys(reports)).toEqual(SLOS.map((slo) => slo.name));
      for (const [name, wanted] of Object.entries(one.expect)) {
        const report = reports[name];
        expect(report?.target).toBe(SLOS.find((slo) => slo.name === name)?.target);
        if (wanted.counted !== undefined) expect(report?.counted).toBe(wanted.counted);
        if (wanted.actual === null) expect(report?.actual).toBeNull();
        else expect(report?.actual ?? Number.NaN).toBeCloseTo(wanted.actual, 9);
        if (wanted.budget === null) expect(report?.errorBudgetRemaining).toBeNull();
        else expect(report?.errorBudgetRemaining ?? Number.NaN).toBeCloseTo(wanted.budget, 9);
      }
    });
  }

  it('counts the calendar month so far in UTC, not last month', async () => {
    await database.ready();
    const now = new Date();
    const start = monthStart(now);
    expect(start.toISOString()).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    await withPlatform(database.db, (tx) =>
      platformDb<ObservabilityTables>(tx)
        .insertInto('observability_metric_points')
        .values([
          {
            period_start: new Date(start.getTime() - 3_600_000),
            span_seconds: 3600,
            metric: METRICS.INBOUND_CALLS.name,
            attributes: JSON.stringify({ answered_by: 'nobody' }),
            value: 40,
            sum: null,
            buckets: null,
          },
          {
            period_start: start,
            span_seconds: 3600,
            metric: METRICS.INBOUND_CALLS.name,
            attributes: JSON.stringify({ answered_by: 'agent' }),
            value: 10,
            sum: null,
            buckets: null,
          },
        ])
        .execute(),
    );
    const report = byName(await currentSlos(database.db, now)).inbound_answered;
    expect(report?.counted).toBe(10);
    expect(report?.actual).toBe(1);
  });
});

describe('GET /v1/ops/slos', () => {
  const operator = (permissions: KitCaller['permissions']): KitCaller => ({
    userId: 'user_operator',
    orgId: 'org_devresponse',
    permissions,
    source: { kind: 'api_key', id: 'key_operator' },
    tokenId: 'tok_operator',
    issuedAt: new Date(Date.now() - 60_000),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const callers: Record<string, KitCaller> = { reader: operator(['voice.ops.read']), nobody: operator([]) };
  const verifier: KitTokenVerifier = {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new KitTokenError('bad_signature', 'unknown test token');
      return found;
    },
  };

  async function get(token: string) {
    const { db } = await database.ready();
    const found: Services = {
      db,
      adapters: {} as AdapterLookup,
      notifications: new FakeNotifications(),
      jobs: {
        send: async () => null,
        retry: async () => false,
        cancel: async () => false,
        metrics: async () => [],
        list: async () => ({ items: [], next: null }),
        get: async () => null,
      },
      now: () => new Date(),
      logger: silent,
      domains: {},
    };
    const { app } = createApiApp({ verifier, routers: [routes], services: found, logger: silent });
    const response = await app.fetch(
      new Request('http://voice.test/v1/ops/slos', { headers: { authorization: `Bearer ${token}` } }),
    );
    return { status: response.status, body: (await response.json()) as { slos: Array<Record<string, unknown>> } };
  }

  it('reports every SLO in 13.4 order, with the share and the budget left', async () => {
    await record(() => calls({ agent: 996, nobody: 4 }));
    const { status, body } = await get('reader');
    expect(status).toBe(200);
    expect(body.slos.map((slo) => slo.name)).toEqual(SLOS.map((slo) => slo.name));
    const answered = body.slos[1];
    expect(answered?.target).toBe(0.995);
    expect(answered?.actual as number).toBeCloseTo(0.996, 9);
    expect(answered?.error_budget_remaining as number).toBeCloseTo(0.2, 9);
    expect(body.slos[2]).toEqual({
      name: 'call_setup_accepted',
      target: 0.95,
      actual: null,
      error_budget_remaining: null,
    });
  });

  it('needs voice.ops.read', async () => {
    const { status } = await get('nobody');
    expect(status).toBe(403);
  });
});
