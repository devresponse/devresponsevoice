// Shared test helpers: a moving clock, Services built from the contracts' fakes and the test
// database, and settings.

import type { Services } from '@devresponse/voice-api-kit';
import type { Binding, Mail } from '@devresponse/voice-contracts';
import {
  type FakeAdapterFactories,
  FakeAdapterLookup,
  FakeFailover,
  FakeMailer,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { FakeNotifications, type VoiceDatabase } from '@devresponse/voice-db';
import { sendNothing } from '@devresponse/voice-db/testing';
import type { QueueMetrics } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import type { ObservabilityEnvValues } from '../src/index.ts';

export const silentLogger = createLogger({ write: () => {} });

/** A logger whose lines a test reads. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) }), lines };
}

/** A clock that starts a minute ahead of the real one (so database-written times are behind it) and moves only when told. */
export function testClock(): { now: () => Date; advance: (ms: number) => void; start: Date } {
  const start = new Date(Math.ceil((Date.now() + 60_000) / 60_000) * 60_000);
  let at = start.getTime();
  return {
    now: () => new Date(at),
    advance: (ms) => {
      at += ms;
    },
    start,
  };
}

export const PAGE_TO = ['oncall@example.test'];

/** Settings with every part off unless given. */
export function settings(values: Partial<ObservabilityEnvValues> = {}): ObservabilityEnvValues {
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
    OTEL_EXPORTER_OTLP_HEADERS: undefined,
    OBSERVABILITY_PAGE_EMAILS: [],
    OBSERVABILITY_DIGEST_EMAILS: [],
    OBSERVABILITY_HEARTBEAT_URL: undefined,
    OBSERVABILITY_SWITCHES_OFF: [],
    OBSERVABILITY_PROBE_ORG_ID: undefined,
    OBSERVABILITY_PROBE_FROM: undefined,
    OBSERVABILITY_PROBE_TO: undefined,
    OBSERVABILITY_PROBE_PASSPHRASE: undefined,
    ...values,
  };
}

export interface FakeWorld {
  services: Services;
  lookup: FakeAdapterLookup;
  failover: FakeFailover;
  mailers: { primary: FakeMailer; backup: FakeMailer };
  /** The queues `jobs.metrics()` reports. */
  queues: QueueMetrics[];
  /** Every page mailed, by either mailer, oldest first. */
  mails(): Mail[];
}

/** Services over the test database and the contracts' fakes, on `now`. */
export function fakeWorld(
  db: Kysely<VoiceDatabase>,
  now: () => Date,
  options: { adapters?: FakeAdapterFactories; bindings?: Binding[]; logger?: Logger } = {},
): FakeWorld {
  const primary = new FakeMailer({ id: 'primary' });
  const backup = new FakeMailer({ id: 'backup' });
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('email', ['primary', 'backup']), ...(options.bindings ?? [])],
    adapters: { email: { primary: () => primary, backup: () => backup }, ...options.adapters },
    now,
  });
  const failover = new FakeFailover({ lookup, now });
  const queues: QueueMetrics[] = [];
  const services: Services = {
    db,
    adapters: lookup,
    notifications: new FakeNotifications(),
    jobs: {
      send: sendNothing(),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => queues.map((queue) => ({ ...queue })),
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now,
    logger: options.logger ?? silentLogger,
    domains: { failover, health: failover.recorder },
  };
  return {
    services,
    lookup,
    failover,
    mailers: { primary, backup },
    queues,
    mails: () => [...primary.sent, ...backup.sent],
  };
}
