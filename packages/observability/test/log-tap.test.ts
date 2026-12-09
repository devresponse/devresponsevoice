// The log tap: every line passes through unchanged; warning and error lines are counted by level and
// message, nothing else of a line is kept, and distinct messages are bounded per process.

import { createLogger } from '@devresponse/voice-core';
import { recordMetrics } from '@devresponse/voice-core/testing';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { createLogTap, LOG_TAP, OBSERVABILITY_METRICS } from '../src/index.ts';

let recorder: ReturnType<typeof recordMetrics>;
beforeEach(() => {
  recorder = recordMetrics();
});
afterEach(() => recorder.stop());

describe('the log tap', () => {
  it('passes every line through unchanged and counts warnings and errors by message', () => {
    const out: string[] = [];
    const tap = createLogTap((line) => out.push(line));
    const logger = createLogger({ write: tap.write, level: 'debug', bindings: { role: 'runner' } });
    logger.debug('quiet');
    logger.info('started');
    logger.warn('vendor slow', { org_id: 'org_a', call_id: 'call_1' });
    logger.error('safety_net.unknown_number', { number_hint: 'x' });
    logger.error('safety_net.unknown_number');
    tap.write('not json at all');
    tap.write('{"level":"error"}');

    expect(out).toHaveLength(7);
    expect(out[5]).toBe('not json at all');
    expect(JSON.parse(out[2] ?? '{}')).toMatchObject({ level: 'warn', msg: 'vendor slow', org_id: 'org_a' });
    expect(recorder.points(OBSERVABILITY_METRICS.LOG_LINES)).toEqual([
      { value: 1, attributes: { level: 'warn', message: 'vendor slow' } },
      { value: 1, attributes: { level: 'error', message: 'safety_net.unknown_number' } },
      { value: 1, attributes: { level: 'error', message: 'safety_net.unknown_number' } },
      { value: 1, attributes: { level: 'error', message: 'other' } },
    ]);
  });

  it('counts at most the bound of distinct messages, the rest as other', () => {
    const tap = createLogTap(() => {}, { maxMessages: 2 });
    const logger = createLogger({ write: tap.write });
    logger.error('first');
    logger.error('second');
    logger.error('third');
    logger.error('first');
    expect(recorder.points(OBSERVABILITY_METRICS.LOG_LINES).map((point) => point.attributes.message)).toEqual([
      'first',
      'second',
      LOG_TAP.OTHER,
      'first',
    ]);
  });

  it('cuts a long message', () => {
    const tap = createLogTap(() => {});
    createLogger({ write: tap.write }).warn('x'.repeat(500));
    const [point] = recorder.points(OBSERVABILITY_METRICS.LOG_LINES);
    expect(String(point?.attributes.message)).toHaveLength(LOG_TAP.MAX_MESSAGE_CHARS);
  });

  it('still writes the line when counting fails', () => {
    recorder.stop();
    const out: string[] = [];
    const tap = createLogTap((line) => out.push(line));
    createLogger({ write: tap.write }).error('no sdk');
    expect(out).toHaveLength(1);
  });
});
