import { LATENCY_BOUNDARIES_MS, METRICS } from '@devresponse/voice-contracts';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { metrics } from '@opentelemetry/api';
import { countMetric, METER_NAME, metricAttributes, OTHER_ATTRIBUTE_VALUE, recordDuration } from '../src/metrics.ts';
import { type MetricsRecorder, recordMetrics } from './metrics-recorder.ts';

describe('metrics', () => {
  let recorder: MetricsRecorder;

  beforeEach(() => {
    recorder = recordMetrics();
  });
  afterEach(() => recorder.stop());

  it('counts with the attributes the catalog allows', () => {
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'safety_net' }, 3);
    expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([
      { value: 1, attributes: { answered_by: 'agent' } },
      { value: 3, attributes: { answered_by: 'safety_net' } },
    ]);
  });

  it("makes each instrument once, with the catalog's unit, description and buckets", () => {
    recordDuration(METRICS.TOOL_DURATION, 120, { tool: 'getOrgHours', outcome: 'ok' });
    recordDuration(METRICS.TOOL_DURATION, 950, { tool: 'getOrgHours', outcome: 'error' });
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'nobody' });
    const made = recorder.instruments();
    expect(made.get(METRICS.TOOL_DURATION.name)).toEqual({
      kind: 'histogram',
      options: {
        unit: 'ms',
        description: METRICS.TOOL_DURATION.description,
        advice: { explicitBucketBoundaries: [...LATENCY_BOUNDARIES_MS] },
      },
    });
    expect(made.get(METRICS.INBOUND_CALLS.name)).toEqual({
      kind: 'counter',
      options: { unit: '{call}', description: METRICS.INBOUND_CALLS.description },
    });
    expect(made.size).toBe(2);
    expect(recorder.points(METRICS.TOOL_DURATION)).toHaveLength(2);
  });

  it('records a value outside an attribute list, a bad code or a missing attribute as other', () => {
    // A caller that bypasses the types, as JavaScript or a cast can.
    const loose = (value: unknown) => value as never;
    countMetric(METRICS.INBOUND_CALLS, { answered_by: loose('+15555550123') });
    recordDuration(METRICS.FIRST_AGENT_AUDIO, 900, { engine: 'gpt-live' });
    recordDuration(METRICS.FIRST_AGENT_AUDIO, 900, { engine: 'GPT Live, org_123' });
    recordDuration(METRICS.FIRST_AGENT_AUDIO, 900, { engine: 'x'.repeat(65) });
    recordDuration(METRICS.CALL_SETUP_DURATION, 80, loose({}));
    expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([
      { value: 1, attributes: { answered_by: OTHER_ATTRIBUTE_VALUE } },
    ]);
    expect(recorder.points(METRICS.FIRST_AGENT_AUDIO).map((point) => point.attributes.engine)).toEqual([
      'gpt-live',
      'other',
      'other',
    ]);
    expect(recorder.points(METRICS.CALL_SETUP_DURATION)).toEqual([
      { value: 80, attributes: { outcome: OTHER_ATTRIBUTE_VALUE } },
    ]);
  });

  it('drops attributes the catalog has not', () => {
    expect(metricAttributes(METRICS.EVENTS_STREAM_LAG, { stream: 'org', org_id: 'org_1', call_id: 'call_1' })).toEqual({
      stream: 'org',
    });
  });

  it('drops a bad count and a duration that is not a number, and records a negative duration as 0', () => {
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' }, -1);
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' }, Number.NaN);
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' }, Number.POSITIVE_INFINITY);
    recordDuration(METRICS.EVENTS_STREAM_LAG, Number.NaN, { stream: 'ops' });
    recordDuration(METRICS.EVENTS_STREAM_LAG, -12, { stream: 'ops' });
    expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([]);
    expect(recorder.points(METRICS.EVENTS_STREAM_LAG)).toEqual([{ value: 0, attributes: { stream: 'ops' } }]);
  });

  it('uses a meter provider registered after an earlier one, with new instruments', () => {
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    const first = recorder;
    recorder = recordMetrics();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'nobody' });
    expect(first.points(METRICS.INBOUND_CALLS)).toEqual([{ value: 1, attributes: { answered_by: 'agent' } }]);
    expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([{ value: 1, attributes: { answered_by: 'nobody' } }]);
    expect(recorder.instruments().has(METRICS.INBOUND_CALLS.name)).toBe(true);
    // Stopping the replaced recorder leaves the new one registered.
    first.stop();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    expect(recorder.points(METRICS.INBOUND_CALLS)).toHaveLength(2);
  });

  it('records nothing once stopped, through the no-op provider', () => {
    recorder.stop();
    countMetric(METRICS.INBOUND_CALLS, { answered_by: 'agent' });
    expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([]);
    expect(metrics.getMeterProvider().getMeter(METER_NAME)).toBeDefined();
  });
});
