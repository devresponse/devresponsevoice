import { describe, expect, it } from '@devresponse/voice-testing';
import { createLogger, type LogFields } from '../src/logger.ts';
import { withSpan } from '../src/telemetry.ts';

function collect() {
  const lines: LogFields[] = [];
  const write = (line: string) => lines.push(JSON.parse(line) as LogFields);
  return { lines, write };
}

const now = () => new Date('2026-12-08T12:00:00Z');

describe('logger', () => {
  it('writes one JSON object per line with its bindings', () => {
    const { lines, write } = collect();
    const log = createLogger({ write, now, bindings: { role: 'edge' } }).child({ org_id: 'org_1' });
    log.info('call answered', { call_id: 'call_1' });
    expect(lines).toEqual([
      {
        time: '2026-12-08T12:00:00.000Z',
        level: 'info',
        msg: 'call answered',
        role: 'edge',
        org_id: 'org_1',
        call_id: 'call_1',
      },
    ]);
  });

  it('skips levels below the minimum', () => {
    const { lines, write } = collect();
    const log = createLogger({ write, now, level: 'warn' });
    log.debug('a');
    log.info('b');
    log.warn('c');
    log.error('d');
    expect(lines.map((l) => l.msg)).toEqual(['c', 'd']);
  });

  it('redacts secrets at any depth and expands errors', () => {
    const { lines, write } = collect();
    const error = new Error('refused', { cause: new Error('inner') });
    createLogger({ write, now }).error('vendor call failed', {
      request: { headers: { Authorization: 'Bearer abc', accept: 'json' }, apiKey: 'sk-1' },
      webhook_secret: 'whsec',
      error,
    });
    const line = lines[0] as {
      request: { headers: LogFields; apiKey: string };
      webhook_secret: string;
      error: LogFields;
    };
    expect(line.request.headers).toEqual({ Authorization: '[redacted]', accept: 'json' });
    expect(line.request.apiKey).toBe('[redacted]');
    expect(line.webhook_secret).toBe('[redacted]');
    expect(line.error).toMatchObject({ name: 'Error', message: 'refused', cause: { message: 'inner' } });
  });

  it('survives cycles and bigints', () => {
    const { lines, write } = collect();
    const a: LogFields = { n: 10n };
    a.self = a;
    createLogger({ write, now }).info('x', { a });
    expect(lines[0]?.a).toEqual({ n: '10', self: '[circular]' });
  });
});

describe('withSpan', () => {
  it('returns what the work returns and rethrows what it throws', async () => {
    expect(await withSpan('ok', async () => 42)).toBe(42);
    await expect(withSpan('fails', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});
