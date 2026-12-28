// The page rules over the metric store: each SLO's fast burn (both pairs of windows, the floor of bad
// events, a latency SLO), the safety net taking calls, and the two operator log lines, each firing
// and resolving through the evaluator, with data points written at chosen minutes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEAD_MANS_SWITCH_NAMES, METRICS, SLO_TARGETS, SLOS } from '@devresponse/voice-contracts';
import { findRepoRoot } from '@devresponse/voice-core';
import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import {
  BURN_ALERTS,
  burnRate,
  createEvaluator,
  OBSERVABILITY_METRICS,
  PAGE_RULES,
  PAGED_LOG_LINES,
  pageSubject,
  RESOLVE_AFTER_MS,
  STORED_METRICS,
} from '../src/index.ts';
import type { ObservabilityTables } from '../src/tables.ts';
import { fakeWorld, PAGE_TO, settings, testClock } from './helpers.ts';

const database = useTestDatabase();
const MINUTE_MS = 60_000;

beforeAll(async () => {
  await database.ready();
});

afterEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const q = platformDb<ObservabilityTables>(tx);
    await q.deleteFrom('observability_metric_points').execute();
    await q.deleteFrom('observability_alerts').execute();
    await q.deleteFrom('observability_evaluator').execute();
  });
});

type Clock = ReturnType<typeof testClock>;

/** A minute row, `minutesAgo` before the clock's minute. */
async function point(
  clock: Clock,
  minutesAgo: number,
  metric: string,
  attributes: Record<string, string>,
  value: number,
  buckets?: number[],
) {
  const minute = Math.floor(clock.now().getTime() / MINUTE_MS) * MINUTE_MS - minutesAgo * MINUTE_MS;
  await withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .insertInto('observability_metric_points')
      .values({
        period_start: new Date(minute),
        span_seconds: 60,
        metric,
        attributes: JSON.stringify(attributes) as never,
        value,
        sum: buckets === undefined ? null : 0,
        buckets: buckets ?? null,
      })
      .execute(),
  );
}

/** Inbound calls by who answered, `minutesAgo` before now. */
async function calls(clock: Clock, minutesAgo: number, counts: Record<string, number>) {
  for (const [answeredBy, n] of Object.entries(counts)) {
    await point(clock, minutesAgo, METRICS.INBOUND_CALLS.name, { answered_by: answeredBy }, n);
  }
}

function evaluatorFor(ruleName: string, clock: Clock) {
  const world = fakeWorld(database.db, clock.now);
  const evaluator = createEvaluator({
    services: world.services,
    settings: settings({ OBSERVABILITY_PAGE_EMAILS: PAGE_TO, OBSERVABILITY_SWITCHES_OFF: [...DEAD_MANS_SWITCH_NAMES] }),
    rules: PAGE_RULES.filter((rule) => rule.name === ruleName),
  });
  return { world, evaluator };
}

describe('burnRate', () => {
  it('is the bad share over the allowed share; 0 with nothing counted', () => {
    expect(burnRate({ target: 0.999 }, { good: 0, counted: 0 })).toBe(0);
    expect(burnRate({ target: 0.999 }, { good: 999, counted: 1_000 })).toBeCloseTo(1, 6);
    expect(burnRate({ target: 0.95 }, { good: 90, counted: 100 })).toBeCloseTo(2, 6);
    expect(burnRate({ target: 1 }, { good: 9, counted: 10 })).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('the fast burn page', () => {
  it('fires on the 1 h pair, says the rates and counts, and resolves once both pairs cool down', async () => {
    const clock = testClock();
    const { world, evaluator } = evaluatorFor('slo_fast_burn', clock);
    // 5 missed of 100 in the last minute: 5% against 0.1% allowed (0.5% by agent), a burn of 50 (10) on every window.
    await calls(clock, 0, { agent: 95, nobody: 5 });
    let run = await evaluator.runOnce();
    expect(run.firing).toEqual(['burn:inbound_answered', 'burn:inbound_answered_by_agent']);
    const fired = world.mails().find((mail) => mail.subject === pageSubject('burn:inbound_answered'));
    expect(fired?.text).toContain('burns its budget at 50.0x over the last 1h (5 bad of 100)');
    expect(fired?.text).toContain('docs/runbooks/slo-fast-burn.md#inbound-answered');

    // 6 minutes on, the 6 h pair still burns (its short window is 30 minutes).
    clock.advance(6 * MINUTE_MS);
    run = await evaluator.runOnce();
    expect(run.firing).toEqual(['burn:inbound_answered', 'burn:inbound_answered_by_agent']);
    // 31 minutes on, both short windows are empty; it resolves RESOLVE_AFTER_MS later.
    clock.advance(25 * MINUTE_MS);
    run = await evaluator.runOnce();
    expect(run.firing).toEqual([]);
    expect(run.pagesSent).toBe(0);
    clock.advance(RESOLVE_AFTER_MS);
    run = await evaluator.runOnce();
    expect(run.pagesSent).toBe(2);
    expect(world.mails().filter((mail) => mail.text.startsWith('RESOLVED'))).toHaveLength(2);
  });

  it('fires on the 6 h pair when the last hour is quiet but the last 30 minutes are not', async () => {
    const clock = testClock();
    const { world, evaluator } = evaluatorFor('slo_fast_burn', clock);
    await calls(clock, 20, { agent: 97, nobody: 3 });
    const run = await evaluator.runOnce();
    expect(run.firing).toContain('burn:inbound_answered');
    const fired = world.mails().find((mail) => mail.subject === pageSubject('burn:inbound_answered'));
    expect(fired?.text).toContain('over the last 6h (3 bad of 100)');
    expect(fired?.text).not.toContain('over the last 1h');
  });

  it(`needs ${BURN_ALERTS.MIN_BAD_EVENTS_TO_PAGE} bad events in the long window, however high the rate`, async () => {
    const clock = testClock();
    const { evaluator } = evaluatorFor('slo_fast_burn', clock);
    await calls(clock, 0, { agent: 8, nobody: 2 });
    expect((await evaluator.runOnce()).firing).toEqual([]);
  });

  it('ignores calls the caller left and calls the safety net took for limits', async () => {
    const clock = testClock();
    const { evaluator } = evaluatorFor('slo_fast_burn', clock);
    await calls(clock, 0, { agent: 10, caller_left: 50, safety_net_limits: 50 });
    expect((await evaluator.runOnce()).firing).toEqual([]);
  });

  it('fires for a latency SLO on events over its threshold', async () => {
    const clock = testClock();
    const { evaluator } = evaluatorFor('slo_fast_burn', clock);
    const slo = SLOS.find((one) => one.name === 'call_setup_accepted');
    const spec = STORED_METRICS.get(METRICS.CALL_SETUP_DURATION.name);
    if (slo === undefined || spec?.kind !== 'histogram') throw new Error('catalog changed');
    const over = spec.boundaries.indexOf(SLO_TARGETS.CALL_SETUP_P95_MS) + 1;
    const buckets = spec.boundaries.map(() => 0).concat(0);
    // 50 of 60 over 300 ms: 83% against 5% allowed, a burn of about 17.
    buckets[0] = 10;
    buckets[over] = 50;
    await point(clock, 0, METRICS.CALL_SETUP_DURATION.name, { outcome: 'accepted' }, 60, buckets);
    // Slow events of another outcome don't count.
    await point(clock, 0, METRICS.CALL_SETUP_DURATION.name, { outcome: 'rejected' }, 10, buckets);
    expect((await evaluator.runOnce()).firing).toEqual(['burn:call_setup_accepted']);
  });
});

describe('the safety net page', () => {
  it('fires on calls the safety net took, not on those it took for limits, and resolves', async () => {
    const clock = testClock();
    const { world, evaluator } = evaluatorFor('safety_net_took_calls', clock);
    await calls(clock, 0, { safety_net_limits: 4 });
    expect((await evaluator.runOnce()).firing).toEqual([]);
    clock.advance(MINUTE_MS);
    await calls(clock, 0, { safety_net: 2 });
    expect((await evaluator.runOnce()).firing).toEqual(['safety_net:calls']);
    const [fired] = world.mails();
    expect(fired?.subject).toBe(pageSubject('safety_net:calls'));
    expect(fired?.text).toContain('took 2 inbound call(s) in the last 10 minutes');
    // Out of the window 10 minutes later; resolved RESOLVE_AFTER_MS after that.
    clock.advance(10 * MINUTE_MS);
    let run = await evaluator.runOnce();
    expect(run.firing).toEqual([]);
    expect(run.pagesSent).toBe(0);
    clock.advance(RESOLVE_AFTER_MS);
    run = await evaluator.runOnce();
    expect(run.pagesSent).toBe(1);
    expect(world.mails()[1]?.text).toMatch(/^RESOLVED at /);
  });
});

describe('the log line pages', () => {
  const cases = [
    ['safety_net_took_calls', PAGED_LOG_LINES.safetyNetUnknownNumbers],
    ['breaker_could_not_move', PAGED_LOG_LINES.breakerCouldNotMove],
    ['do_not_call_unknown_key', PAGED_LOG_LINES.doNotCallUnknownKey],
  ] as const;

  for (const [rule, line] of cases) {
    it(`${line.key} fires on its error line, not on a warning with the same text, and resolves`, async () => {
      const clock = testClock();
      const { world, evaluator } = evaluatorFor(rule, clock);
      const metric = OBSERVABILITY_METRICS.LOG_LINES.name;
      await point(clock, 0, metric, { level: 'warn', message: line.message }, 3);
      expect((await evaluator.runOnce()).firing).toEqual([]);
      clock.advance(MINUTE_MS);
      await point(clock, 0, metric, { level: 'error', message: line.message }, 2);
      expect((await evaluator.runOnce()).firing).toEqual([line.key]);
      const fired = world.mails().find((mail) => mail.subject === pageSubject(line.key));
      expect(fired?.text).toContain(`logged "${line.message}" 2 time(s)`);
      expect(fired?.text).toContain(line.runbook);
      // Still firing just inside its window; out of it once the window has passed.
      clock.advance(line.windowMs - MINUTE_MS);
      expect((await evaluator.runOnce()).firing).toEqual([line.key]);
      clock.advance(MINUTE_MS);
      expect((await evaluator.runOnce()).firing).toEqual([]);
      clock.advance(RESOLVE_AFTER_MS);
      expect((await evaluator.runOnce()).pagesSent).toBe(1);
      expect(world.mails().at(-1)?.text).toMatch(/^RESOLVED at /);
    });
  }

  it('each message is still the one its package logs, at error', () => {
    const root = findRepoRoot();
    const sources: Record<string, string> = {
      'modules/calls/safety-net': readFileSync(join(root, 'modules/calls/safety-net/src/import.ts'), 'utf8'),
      'modules/ops/failover': readFileSync(join(root, 'modules/ops/failover/src/alerts.ts'), 'utf8'),
      'modules/calls/consent': readFileSync(join(root, 'modules/calls/consent/src/purge.ts'), 'utf8'),
    };
    for (const line of Object.values(PAGED_LOG_LINES)) {
      expect(sources[line.owner]).toContain(`'${line.message}'`);
    }
    expect(sources['modules/calls/safety-net']).toContain('logger.error(ALERTS.tookUnknownCalls');
    expect(sources['modules/ops/failover']).toContain(`logger?.error('${PAGED_LOG_LINES.breakerCouldNotMove.message}'`);
    expect(sources['modules/calls/consent']).toContain('logger.error(UNKNOWN_KEY_ALERT');
  });
});
