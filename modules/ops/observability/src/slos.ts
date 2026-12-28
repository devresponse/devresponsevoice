// The SLOs of 13.4 from the metric store (contracts SLOS, QUESTIONS.md Q269; docs/briefs/W1-OPS.md,
// "GET /v1/ops/slos"). Each SLO is the share of good events among those counted: for an availability
// SLO, the data points whose attributes it names as good; for a latency SLO ("p95 under X"), the
// events at or under its threshold, which is one of the histogram's boundaries, so the share is
// counted, not interpolated. The error budget is `1 - target` of the counted events.

import { SLOS, type SloSpec } from '@devresponse/voice-contracts';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { readSeries, STORED_METRICS, type StoredSeries } from './store.ts';

/** Good and counted events of one SLO over a window. */
export interface SloEvents {
  good: number;
  counted: number;
}

/** One SLO as `/v1/ops/slos` reports it. */
export interface SloReport {
  name: string;
  target: number;
  /** The share of good events among those counted; null while nothing was counted. */
  actual: number | null;
  /** One minus the bad events over the budget (`1 - target` of those counted), kept in [0, 1]; null while nothing was counted. */
  errorBudgetRemaining: number | null;
  good: number;
  counted: number;
}

function matches(attributes: Readonly<Record<string, string>>, wanted?: Readonly<Record<string, readonly string[]>>) {
  if (wanted === undefined) return true;
  return Object.entries(wanted).every(([key, values]) => {
    const value = attributes[key];
    return value !== undefined && values.includes(value);
  });
}

/**
 * The good and counted events of `slo` among `series` (any window). A latency SLO whose threshold
 * isn't one of its metric's boundaries is a programming error: the contracts keep them in step.
 */
export function sloEvents(slo: SloSpec, series: readonly StoredSeries[]): SloEvents {
  const events: SloEvents = { good: 0, counted: 0 };
  const spec = STORED_METRICS.get(slo.metric);
  let goodBuckets = 0;
  if (slo.thresholdMs !== undefined) {
    if (spec?.kind !== 'histogram') throw new Error(`SLO ${slo.name}: ${slo.metric} is not a histogram`);
    const at = spec.boundaries.indexOf(slo.thresholdMs);
    if (at < 0) throw new Error(`SLO ${slo.name}: ${slo.thresholdMs} ms is not a boundary of ${slo.metric}`);
    // OpenTelemetry's explicit buckets hold values up to and including their upper boundary, so
    // buckets 0..at hold every event at or under the threshold.
    goodBuckets = at + 1;
  }
  for (const one of series) {
    if (one.metric !== slo.metric || !matches(one.attributes, slo.counted)) continue;
    events.counted += one.value;
    if (slo.thresholdMs !== undefined) {
      events.good += (one.buckets ?? []).slice(0, goodBuckets).reduce((sum, n) => sum + n, 0);
    } else if (matches(one.attributes, slo.good)) {
      events.good += one.value;
    }
  }
  return events;
}

/** `actual` and the budget left, from good and counted events (null while nothing was counted). */
export function sloReport(slo: SloSpec, events: SloEvents): SloReport {
  const { good, counted } = events;
  if (counted <= 0) {
    return { name: slo.name, target: slo.target, actual: null, errorBudgetRemaining: null, good, counted };
  }
  const actual = good / counted;
  const budget = (1 - slo.target) * counted;
  const bad = counted - good;
  const remaining = budget > 0 ? 1 - bad / budget : bad > 0 ? 0 : 1;
  return {
    name: slo.name,
    target: slo.target,
    actual,
    errorBudgetRemaining: Math.min(1, Math.max(0, remaining)),
    good,
    counted,
  };
}

/** The first instant of `now`'s calendar month, in UTC (13.4: "a month"; contracts Q269). */
export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Every SLO of 13.4, in its order, over the calendar month so far in UTC. */
export async function currentSlos(db: Kysely<VoiceDatabase>, now: Date): Promise<SloReport[]> {
  const metricsRead = [...new Set(SLOS.map((slo) => slo.metric))];
  // Data points are stored by the minute their export closed in, so the current minute is included.
  const to = new Date(now.getTime() + 60_000);
  const series = await readSeries(db, { from: monthStart(now), to, metrics: metricsRead });
  return SLOS.map((slo) => sloReport(slo, sloEvents(slo, series)));
}
