// Voice's own store of the SLO metrics (docs/briefs QUESTIONS.md Q30; QUESTIONS.md Q1): a push
// exporter that writes each minute's delta data points into `observability_metric_points`, insert-only,
// and the reads, roll-up and retention over it. `/v1/ops/slos` and the burn-rate rules read only this
// store, so the SLOs and the pages never depend on a monitoring provider's query language or uptime.

import { METRICS, type MetricSpec } from '@devresponse/voice-contracts';
import { type Logger, METER_NAME } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type ExportResult, ExportResultCode } from '@opentelemetry/core';
import {
  AggregationTemporality,
  DataPointType,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';
import { type Kysely, sql } from 'kysely';
import { OBSERVABILITY_METRICS } from './metrics.ts';
import type { ObservabilityTables } from './tables.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long the store keeps what (Q30: "rolled up into hours after a few days and kept 13 months"). */
export const METRIC_STORE = {
  /** Minute rows older than this are rolled up into hour rows. Longer than the slowest burn window (3 days). */
  MINUTES_KEPT_MS: 4 * DAY_MS,
  /** Hour rows older than this are deleted: 13 months, counted as 396 days. */
  HOURS_KEPT_MS: 396 * DAY_MS,
  /** How often each copy exports (Q30: "every minute"). */
  EXPORT_INTERVAL_MS: MINUTE_MS,
} as const;

/** Every metric the store keeps, by name: the contracts' catalog and W1-OPS's own. */
export const STORED_METRICS: ReadonlyMap<string, MetricSpec> = new Map(
  [...Object.values(METRICS), ...Object.values(OBSERVABILITY_METRICS)].map((spec) => [spec.name, spec]),
);

type Db = Kysely<VoiceDatabase> | Kysely<unknown>;

interface PointRow {
  period_start: Date;
  span_seconds: number;
  metric: string;
  attributes: string;
  value: number;
  sum: number | null;
  buckets: number[] | null;
}

function minuteOf(ms: number): Date {
  return new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS);
}

function hrTimeMs(time: readonly [number, number]): number {
  return time[0] * 1_000 + time[1] / 1_000_000;
}

/** Attributes as stored: strings only, keys sorted, so equal sets compare equal anywhere. */
function attributesJson(attributes: Readonly<Record<string, unknown>>): string {
  const out: Record<string, string> = {};
  for (const key of Object.keys(attributes).sort()) out[key] = String(attributes[key]);
  return JSON.stringify(out);
}

function sameBoundaries(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** The rows one export writes: only the catalog's metrics on Voice's meter, and none that are empty. */
export function rowsOf(resourceMetrics: ResourceMetrics, onMismatch: (metric: string) => void): PointRow[] {
  const rows: PointRow[] = [];
  for (const scope of resourceMetrics.scopeMetrics) {
    if (scope.scope.name !== METER_NAME) continue;
    for (const metric of scope.metrics) {
      const spec = STORED_METRICS.get(metric.descriptor.name);
      if (spec === undefined) continue;
      if (metric.dataPointType === DataPointType.SUM && spec.kind === 'counter') {
        for (const point of metric.dataPoints) {
          if (!(point.value > 0)) continue;
          rows.push({
            period_start: minuteOf(hrTimeMs(point.endTime)),
            span_seconds: 60,
            metric: spec.name,
            attributes: attributesJson(point.attributes),
            value: point.value,
            sum: null,
            buckets: null,
          });
        }
      } else if (metric.dataPointType === DataPointType.HISTOGRAM && spec.kind === 'histogram') {
        for (const point of metric.dataPoints) {
          if (!(point.value.count > 0)) continue;
          if (!sameBoundaries(point.value.buckets.boundaries, spec.boundaries)) {
            onMismatch(spec.name);
            continue;
          }
          rows.push({
            period_start: minuteOf(hrTimeMs(point.endTime)),
            span_seconds: 60,
            metric: spec.name,
            attributes: attributesJson(point.attributes),
            value: point.value.count,
            sum: point.value.sum ?? 0,
            buckets: [...point.value.buckets.counts],
          });
        }
      } else {
        onMismatch(spec.name);
      }
    }
  }
  return rows;
}

/**
 * The push exporter behind each edge and runner copy's store reader: delta temporality, one insert per
 * export. A failed insert loses that minute of this copy (logged as `observability.store_export_failed`,
 * which the digest counts); the next export carries on.
 */
export class MetricStoreExporter implements PushMetricExporter {
  readonly #db: Db;
  readonly #logger: Logger;
  readonly #pending = new Set<Promise<void>>();
  readonly #mismatched = new Set<string>();
  #stopped = false;

  constructor(options: { db: Db; logger: Logger }) {
    this.#db = options.db;
    this.#logger = options.logger;
  }

  export(metrics: ResourceMetrics, done: (result: ExportResult) => void): void {
    if (this.#stopped) {
      done({ code: ExportResultCode.FAILED, error: new Error('the metric store exporter is stopped') });
      return;
    }
    const rows = rowsOf(metrics, (metric) => {
      if (this.#mismatched.has(metric)) return;
      this.#mismatched.add(metric);
      this.#logger.error('observability.metric_shape_mismatch', { metric });
    });
    const work = this.#write(rows).then(
      () => done({ code: ExportResultCode.SUCCESS }),
      (error: unknown) => {
        this.#logger.warn('observability.store_export_failed', { error, rows: rows.length });
        done({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error(String(error)) });
      },
    );
    this.#pending.add(work);
    void work.finally(() => this.#pending.delete(work));
  }

  async #write(rows: PointRow[]): Promise<void> {
    if (rows.length === 0) return;
    await withPlatform(this.#db, (tx) =>
      platformDb<ObservabilityTables>(tx).insertInto('observability_metric_points').values(rows).execute(),
    );
  }

  selectAggregationTemporality(): AggregationTemporality {
    return AggregationTemporality.DELTA;
  }

  async forceFlush(): Promise<void> {
    await Promise.all([...this.#pending]);
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
    this.#stopped = true;
  }
}

/** One metric and attribute set's totals over a window. */
export interface StoredSeries {
  metric: string;
  attributes: Readonly<Record<string, string>>;
  /** A counter's sum, or a histogram's count. */
  value: number;
  /** A histogram's count per bucket, on the catalog's boundaries; null for a counter. */
  buckets: number[] | null;
}

/**
 * Every series of these metrics with data points whose period starts in [from, to), added up across
 * copies and periods. An hour row counts whole in the window its hour starts in.
 */
export async function readSeries(
  db: Db,
  window: { from: Date; to: Date; metrics: readonly string[] },
): Promise<StoredSeries[]> {
  if (window.metrics.length === 0) return [];
  return withPlatform(db, async (tx) => {
    const q = platformDb<ObservabilityTables>(tx);
    const totals = await q
      .selectFrom('observability_metric_points')
      .select(['metric', 'attributes', sql<string>`sum(value)`.as('value')])
      .where('metric', 'in', [...window.metrics])
      .where('period_start', '>=', window.from)
      .where('period_start', '<', window.to)
      .groupBy(['metric', 'attributes'])
      .execute();
    const { rows: buckets } = await sql<{ metric: string; attributes: Record<string, string>; i: string; n: string }>`
      select p.metric, p.attributes, b.i, sum(b.n) as n
        from observability_metric_points p
        cross join lateral unnest(p.buckets) with ordinality as b(n, i)
       where p.metric in (${sql.join([...window.metrics])})
         and p.period_start >= ${window.from} and p.period_start < ${window.to}
         and p.buckets is not null
       group by p.metric, p.attributes, b.i`.execute(q);
    const key = (metric: string, attributes: Readonly<Record<string, string>>) =>
      `${metric}\u0000${attributesJson(attributes)}`;
    const series = new Map<string, StoredSeries>();
    for (const row of totals) {
      series.set(key(row.metric, row.attributes), {
        metric: row.metric,
        attributes: row.attributes,
        value: Number(row.value),
        buckets: null,
      });
    }
    for (const row of buckets) {
      const found = series.get(key(row.metric, row.attributes));
      if (found === undefined) continue;
      const list = found.buckets ?? [];
      list[Number(row.i) - 1] = Number(row.n);
      found.buckets = list;
    }
    for (const found of series.values()) {
      if (found.buckets !== null) found.buckets = Array.from(found.buckets, (n) => n ?? 0);
    }
    return [...series.values()].sort((a, b) => (key(a.metric, a.attributes) < key(b.metric, b.attributes) ? -1 : 1));
  });
}

/**
 * Rolls minute rows older than MINUTES_KEPT_MS into hour rows, whole hours only, and deletes them, in
 * one transaction; then deletes hour rows older than HOURS_KEPT_MS. Returns what it did. Safe to run
 * twice: a second run finds no old minute rows left.
 */
export async function rollUpMetricStore(db: Db, now: Date): Promise<{ rolledUp: number; deleted: number }> {
  const minutesBefore = new Date(Math.floor((now.getTime() - METRIC_STORE.MINUTES_KEPT_MS) / HOUR_MS) * HOUR_MS);
  const hoursBefore = new Date(now.getTime() - METRIC_STORE.HOURS_KEPT_MS);
  return withPlatform(db, async (tx) => {
    const q = platformDb<ObservabilityTables>(tx);
    const { rows: moved } = await sql<{ moved: string }>`
      with old as (
        delete from observability_metric_points
         where span_seconds = 60 and period_start < ${minutesBefore}
        returning period_start, metric, attributes, value, sum, buckets
      ),
      totals as (
        select date_trunc('hour', period_start, 'UTC') as hour, metric, attributes,
               sum(value) as value, sum(sum) as sum
          from old
         group by 1, 2, 3
      ),
      bucket_sums as (
        select date_trunc('hour', o.period_start, 'UTC') as hour, o.metric, o.attributes, b.i, sum(b.n)::bigint as n
          from old o
          cross join lateral unnest(o.buckets) with ordinality as b(n, i)
         group by 1, 2, 3, 4
      ),
      bucket_arrays as (
        select hour, metric, attributes, array_agg(n order by i) as buckets
          from bucket_sums
         group by 1, 2, 3
      ),
      inserted as (
        insert into observability_metric_points (period_start, span_seconds, metric, attributes, value, sum, buckets)
        select t.hour, 3600, t.metric, t.attributes, t.value, t.sum, a.buckets
          from totals t
          left join bucket_arrays a on a.hour = t.hour and a.metric = t.metric and a.attributes = t.attributes
        returning 1
      )
      select (select count(*) from old)::text as moved`.execute(q);
    const deleted = await q
      .deleteFrom('observability_metric_points')
      .where('span_seconds', '=', 3600)
      .where('period_start', '<', hoursBefore)
      .executeTakeFirst();
    return { rolledUp: Number(moved[0]?.moved ?? 0), deleted: Number(deleted.numDeletedRows) };
  });
}
