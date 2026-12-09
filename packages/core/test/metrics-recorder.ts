// A meter provider for tests (`@devresponse/voice-core/testing`): it keeps every data point recorded
// through `countMetric` and `recordDuration` (src/metrics.ts), so a package's tests can check what
// it measures. Register it before the code under test runs and stop it after each test, since the
// global meter provider is the whole process's:
//
//   let recorder: MetricsRecorder;
//   beforeEach(() => { recorder = recordMetrics(); });
//   afterEach(() => recorder.stop());
//   ...
//   expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([{ value: 1, attributes: { answered_by: 'agent' } }]);

import type { MetricSpec } from '@devresponse/voice-contracts';
import {
  type Attributes,
  type Counter,
  createNoopMeter,
  type Histogram,
  type Meter,
  type MeterProvider,
  type MetricOptions,
  metrics,
} from '@opentelemetry/api';

/** One data point: a counter's increment or a histogram's value. */
export interface RecordedPoint {
  value: number;
  attributes: Attributes;
}

/** An instrument the code under test made, with the options it gave. */
export interface RecordedInstrument {
  kind: 'counter' | 'histogram';
  options: MetricOptions;
}

export interface MetricsRecorder {
  /** The data points recorded for the metric since the recorder started or was last cleared, in order. */
  points(spec: MetricSpec): RecordedPoint[];
  /** The instruments made, by name. */
  instruments(): ReadonlyMap<string, RecordedInstrument>;
  /** Forgets the data points recorded so far. The instruments stay. */
  clear(): void;
  /** Unregisters the recorder: the global meter provider is the no-op one again. */
  stop(): void;
}

/** Registers a recording meter provider as the global one, replacing any registered before. */
export function recordMetrics(): MetricsRecorder {
  const points = new Map<string, RecordedPoint[]>();
  const made = new Map<string, RecordedInstrument>();
  const push = (name: string) => (value: number, attributes?: Attributes) => {
    const list = points.get(name) ?? [];
    list.push({ value, attributes: { ...(attributes ?? {}) } });
    points.set(name, list);
  };
  // Every other kind of instrument stays a no-op: the catalog has counters and histograms only.
  const meter = Object.assign(Object.create(createNoopMeter()) as Meter, {
    createCounter(name: string, options: MetricOptions = {}): Counter {
      made.set(name, { kind: 'counter', options });
      return { add: push(name) };
    },
    createHistogram(name: string, options: MetricOptions = {}): Histogram {
      made.set(name, { kind: 'histogram', options });
      return { record: push(name) };
    },
  });
  const provider: MeterProvider = { getMeter: () => meter };
  metrics.disable();
  metrics.setGlobalMeterProvider(provider);
  return {
    points: (spec) => [...(points.get(spec.name) ?? [])],
    instruments: () => made,
    clear: () => points.clear(),
    stop: () => {
      if (metrics.getMeterProvider() === provider) metrics.disable();
    },
  };
}
