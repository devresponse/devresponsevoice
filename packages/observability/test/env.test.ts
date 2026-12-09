// W1-OPS's settings: all optional, and the OTLP endpoints refuse plain http off this computer, since
// the headers carry the provider's token.

import { describe, expect, it } from '@devresponse/voice-testing';
import { env } from '../src/index.ts';

describe('the settings', () => {
  it('are all optional, for the edge and the runner only', () => {
    expect([...env.roles]).toEqual(['edge', 'runner']);
    expect(env.read({}).OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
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
});
