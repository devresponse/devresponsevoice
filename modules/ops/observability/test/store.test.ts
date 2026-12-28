// The metric store's roll-up and retention: minute rows past MINUTES_KEPT_MS become hour rows with the
// same totals and buckets, hour rows past 13 months go, and what the SLOs read is unchanged.

import { LATENCY_BOUNDARIES_MS, METRICS } from '@devresponse/voice-contracts';
import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { METRIC_STORE, readSeries, rollUpMetricStore } from '../src/index.ts';
import type { ObservabilityTables } from '../src/tables.ts';

const database = useTestDatabase();
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const NOW = new Date(Date.UTC(2026, 11, 20, 12, 30));

afterEach(async () => {
  await withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx).deleteFrom('observability_metric_points').execute(),
  );
});

function buckets(at: Record<number, number>): number[] {
  return Array.from({ length: LATENCY_BOUNDARIES_MS.length + 1 }, (_, i) => at[i] ?? 0);
}

async function insert(
  rows: Array<{ at: Date; span?: number; metric: string; attributes: object; value: number; buckets?: number[] }>,
) {
  await withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .insertInto('observability_metric_points')
      .values(
        rows.map((row) => ({
          period_start: row.at,
          span_seconds: row.span ?? 60,
          metric: row.metric,
          attributes: JSON.stringify(row.attributes),
          value: row.value,
          sum: row.buckets === undefined ? null : row.value * 100,
          buckets: row.buckets ?? null,
        })),
      )
      .execute(),
  );
}

async function all() {
  return withPlatform(database.db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .selectFrom('observability_metric_points')
      .select(['period_start', 'span_seconds', 'metric', 'attributes', 'value', 'sum', 'buckets'])
      .orderBy('period_start')
      .orderBy('metric')
      .orderBy(sql`attributes::text`)
      .execute(),
  );
}

describe('the roll-up', () => {
  it('turns old minutes into hours with the same totals, and leaves recent minutes alone', async () => {
    await database.ready();
    const old = new Date(Math.floor((NOW.getTime() - METRIC_STORE.MINUTES_KEPT_MS) / HOUR_MS) * HOUR_MS - 2 * HOUR_MS);
    const recent = new Date(NOW.getTime() - 10 * MINUTE_MS);
    const latency = METRICS.CALL_SETUP_DURATION.name;
    const calls = METRICS.INBOUND_CALLS.name;
    await insert([
      // Two copies in one minute, and another minute of the same hour.
      { at: old, metric: calls, attributes: { answered_by: 'agent' }, value: 3 },
      { at: old, metric: calls, attributes: { answered_by: 'agent' }, value: 2 },
      { at: new Date(old.getTime() + 59 * MINUTE_MS), metric: calls, attributes: { answered_by: 'agent' }, value: 1 },
      { at: old, metric: calls, attributes: { answered_by: 'nobody' }, value: 1 },
      { at: new Date(old.getTime() + HOUR_MS), metric: calls, attributes: { answered_by: 'agent' }, value: 7 },
      { at: old, metric: latency, attributes: { outcome: 'accepted' }, value: 3, buckets: buckets({ 3: 2, 5: 1 }) },
      {
        at: new Date(old.getTime() + MINUTE_MS),
        metric: latency,
        attributes: { outcome: 'accepted' },
        value: 2,
        buckets: buckets({ 5: 1, 9: 1 }),
      },
      { at: recent, metric: calls, attributes: { answered_by: 'agent' }, value: 4 },
    ]);
    const window = { from: new Date(old.getTime() - HOUR_MS), to: NOW, metrics: [calls, latency] };
    const before = await readSeries(database.db, window);

    const done = await rollUpMetricStore(database.db, NOW);
    expect(done).toEqual({ rolledUp: 7, deleted: 0 });
    expect(await readSeries(database.db, window)).toEqual(before);

    const rows = await all();
    expect(
      rows.map((row) => [row.period_start.toISOString(), row.span_seconds, row.metric, row.attributes, row.value]),
    ).toEqual([
      [old.toISOString(), 3600, latency, { outcome: 'accepted' }, 5],
      [old.toISOString(), 3600, calls, { answered_by: 'agent' }, 6],
      [old.toISOString(), 3600, calls, { answered_by: 'nobody' }, 1],
      [new Date(old.getTime() + HOUR_MS).toISOString(), 3600, calls, { answered_by: 'agent' }, 7],
      [recent.toISOString(), 60, calls, { answered_by: 'agent' }, 4],
    ]);
    const hourOfLatency = rows.find((row) => row.metric === latency);
    expect((hourOfLatency?.buckets ?? []).map(Number)).toEqual(buckets({ 3: 2, 5: 2, 9: 1 }));
    expect(hourOfLatency?.sum).toBe(500);

    expect(await rollUpMetricStore(database.db, NOW)).toEqual({ rolledUp: 0, deleted: 0 });
  });

  it('deletes hour rows past 13 months', async () => {
    await database.ready();
    const expired = new Date(Math.floor((NOW.getTime() - METRIC_STORE.HOURS_KEPT_MS) / HOUR_MS) * HOUR_MS - HOUR_MS);
    const kept = new Date(expired.getTime() + 2 * HOUR_MS);
    await insert([
      { at: expired, span: 3600, metric: METRICS.INBOUND_CALLS.name, attributes: { answered_by: 'agent' }, value: 1 },
      { at: kept, span: 3600, metric: METRICS.INBOUND_CALLS.name, attributes: { answered_by: 'agent' }, value: 1 },
    ]);
    expect(await rollUpMetricStore(database.db, NOW)).toEqual({ rolledUp: 0, deleted: 1 });
    expect((await all()).map((row) => row.period_start.toISOString())).toEqual([kept.toISOString()]);
  });

  it('refuses a row whose period is not a whole minute or hour', async () => {
    await database.ready();
    await expect(
      insert([{ at: new Date(NOW.getTime() + 1_000), metric: METRICS.INBOUND_CALLS.name, attributes: {}, value: 1 }]),
    ).rejects.toThrow();
  });
});
