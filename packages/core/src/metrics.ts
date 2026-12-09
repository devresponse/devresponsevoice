// OpenTelemetry metrics for the catalog in the contracts (`METRICS`; design 13.4 "SLOs", 20.5 W1-OPS).
// Packages record through `countMetric` and `recordDuration`, never through the OpenTelemetry API
// directly, so every data point carries the catalog's name, unit and buckets. With no SDK registered
// every call is a no-op that costs almost nothing. W1-OPS registers the SDK, its readers and its
// exporters at start, as for spans (telemetry.ts), so nothing here names an exporter or a vendor.
//
// Attributes are codes from the catalog only (contracts telemetry.ts, QUESTIONS.md Q269): a value
// outside an attribute's list, or a `code` that isn't one, is recorded as `other`, never as itself,
// so a metric's cardinality stays bounded whatever a caller passes, and no ID, number, name or words
// (12) can reach a metric.

import {
  type CounterSpec,
  type HistogramSpec,
  METRIC_CODE_PATTERN,
  type MetricAttributes,
  type MetricSpec,
} from '@devresponse/voice-contracts';
import { type Attributes, type Counter, type Histogram, type MeterProvider, metrics } from '@opentelemetry/api';

/** The meter every Voice package records through. */
export const METER_NAME = '@devresponse/voice';

/** What an attribute value the catalog doesn't allow is recorded as. */
export const OTHER_ATTRIBUTE_VALUE = 'other';

// The API keeps no proxy for meters: an instrument made before W1-OPS registers the SDK would stay a
// no-op for good. So instruments are made on first use and kept per provider, and a newly
// registered provider gets its own.
const instruments = new WeakMap<MeterProvider, Map<string, Counter | Histogram>>();

function instrument(spec: MetricSpec): Counter | Histogram {
  const provider = metrics.getMeterProvider();
  let byName = instruments.get(provider);
  if (byName === undefined) {
    byName = new Map();
    instruments.set(provider, byName);
  }
  let made = byName.get(spec.name);
  if (made === undefined) {
    const meter = provider.getMeter(METER_NAME);
    const options = { unit: spec.unit, description: spec.description };
    made =
      spec.kind === 'counter'
        ? meter.createCounter(spec.name, options)
        : meter.createHistogram(spec.name, { ...options, advice: { explicitBucketBoundaries: [...spec.boundaries] } });
    byName.set(spec.name, made);
  }
  return made;
}

/**
 * The attributes a data point of `spec` is recorded with: exactly the catalog's, each value kept when
 * the catalog allows it and `other` when it doesn't or is missing. Others are dropped.
 */
export function metricAttributes(spec: MetricSpec, given: Readonly<Record<string, unknown>>): Attributes {
  const attributes: Attributes = {};
  for (const [key, allowed] of Object.entries(spec.attributes)) {
    const value = given[key];
    const ok =
      typeof value === 'string' && (allowed === 'code' ? METRIC_CODE_PATTERN.test(value) : allowed.includes(value));
    attributes[key] = ok ? value : OTHER_ATTRIBUTE_VALUE;
  }
  return attributes;
}

/** Adds `value` (1 by default) to a counter of the catalog. A value that isn't a finite number of 0 or more is dropped. */
export function countMetric<S extends CounterSpec>(spec: S, attributes: MetricAttributes<S>, value = 1): void {
  if (!Number.isFinite(value) || value < 0) return;
  (instrument(spec) as Counter).add(value, metricAttributes(spec, attributes));
}

/**
 * Records a duration, in milliseconds, in a histogram of the catalog. A duration below 0, which only
 * clocks of two machines can give, is recorded as 0; one that isn't a finite number is dropped.
 */
export function recordDuration<S extends HistogramSpec>(spec: S, ms: number, attributes: MetricAttributes<S>): void {
  if (!Number.isFinite(ms)) return;
  (instrument(spec) as Histogram).record(Math.max(ms, 0), metricAttributes(spec, attributes));
}
