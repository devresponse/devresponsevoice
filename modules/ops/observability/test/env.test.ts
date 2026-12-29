// W1-OPS's settings: all optional, and the OTLP endpoints refuse plain http off this computer, since
// the headers carry the provider's token.

import { describe, expect, it } from '@devresponse/voice-testing';
import { env } from '../src/index.ts';

describe('the settings', () => {
  it('are all optional, for the edge and the runner only', () => {
    expect([...env.roles]).toEqual(['edge', 'runner']);
    expect(env.read({})).toMatchObject({
      OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
      OBSERVABILITY_PAGE_EMAILS: [],
      OBSERVABILITY_DIGEST_EMAILS: [],
      OBSERVABILITY_HEARTBEAT_URL: undefined,
      OBSERVABILITY_SWITCHES_OFF: [],
    });
  });

  it('reads lists of addresses and switches, and names no value it refuses', () => {
    const read = env.read({
      OBSERVABILITY_PAGE_EMAILS: ' oncall@example.test, pager@example.test ,oncall@example.test',
      OBSERVABILITY_SWITCHES_OFF: 'wal_archive,backups',
    });
    expect(read.OBSERVABILITY_PAGE_EMAILS).toEqual(['oncall@example.test', 'pager@example.test']);
    expect(read.OBSERVABILITY_SWITCHES_OFF).toEqual(['wal_archive', 'backups']);
    let message = '';
    try {
      env.read({ OBSERVABILITY_PAGE_EMAILS: 'oncall@example.test,secret-not-an-address' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('item 2 is not valid');
    expect(message).not.toContain('secret-not-an-address');
    expect(() => env.read({ OBSERVABILITY_SWITCHES_OFF: 'nightly' })).toThrow();
  });

  it('takes an https heartbeat URL only', () => {
    expect(() => env.read({ OBSERVABILITY_HEARTBEAT_URL: 'http://localhost/ping' })).toThrow();
    expect(
      env.read({ OBSERVABILITY_HEARTBEAT_URL: 'https://heartbeat.example.test/ping' }).OBSERVABILITY_HEARTBEAT_URL,
    ).toBe('https://heartbeat.example.test/ping');
  });

  it('take an https OTLP endpoint, or http on this computer only', () => {
    for (const ok of [
      'https://otel.example.test',
      'http://localhost:4318',
      'http://127.0.0.1:4318',
      'http://[::1]:4318',
    ]) {
      expect(env.read({ OTEL_EXPORTER_OTLP_ENDPOINT: ok }).OTEL_EXPORTER_OTLP_ENDPOINT).toBe(ok);
    }
    for (const name of [
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    ]) {
      expect(() => env.read({ [name]: 'http://otel.example.test' })).toThrow(/https URL, or http on this computer/);
      expect(() => env.read({ [name]: 'ftp://localhost' })).toThrow();
    }
  });
  it('take the probe settings, and refuse a passphrase with punctuation or a number not in E.164', () => {
    // Fictional numbers only (+1 NPA 555 01xx).
    const read = env.read({
      OBSERVABILITY_PROBE_ORG_ID: 'org_probe',
      OBSERVABILITY_PROBE_FROM: '+15145550101',
      OBSERVABILITY_PROBE_TO: '+15145550102',
      OBSERVABILITY_PROBE_PASSPHRASE: 'blue harbour seven',
    });
    expect(read.OBSERVABILITY_PROBE_PASSPHRASE).toBe('blue harbour seven');
    expect(() => env.read({ OBSERVABILITY_PROBE_PASSPHRASE: 'blue; harbour' })).toThrow();
    expect(() => env.read({ OBSERVABILITY_PROBE_PASSPHRASE: 'abc' })).toThrow();
    expect(() => env.read({ OBSERVABILITY_PROBE_FROM: '5145550101' })).toThrow();
    expect(() => env.read({ OBSERVABILITY_PROBE_ORG_ID: 'org probe' })).toThrow();
  });
});
