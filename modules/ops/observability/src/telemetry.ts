// The OpenTelemetry SDK for one Voice process (design 13.4, 7.1 "Monitoring"; docs/briefs QUESTIONS.md
// Q30). Packages record through packages/core's `withSpan`, `countMetric` and `recordDuration`, on the
// OpenTelemetry API; `startTelemetry` registers what turns those calls into data:
//
// - a context manager on AsyncLocalStorage, so `withSpan`'s spans nest and log lines inside one carry
//   its trace ID, on Bun and Node 24 alike;
// - a tracer provider, whose spans go by OTLP when it is configured;
// - a meter provider with, on the edge and the runner, a reader that exports every minute, with delta
//   temporality, into the metric store (store.ts), and, when OTLP is configured, a second reader that
//   sends the same metrics to the monitoring provider.
//
// The OTLP exporters read the standard OTEL_EXPORTER_OTLP_* variables themselves (env.ts). Nothing in
// Voice reads the monitoring provider back. A crash loses the copy's last minute; `stop()` exports it.

import type { Logger, Role } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AggregationTemporality,
  type IMetricReader,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import type { Kysely } from 'kysely';
import { env } from './env.ts';
import { METRIC_STORE, MetricStoreExporter } from './store.ts';

/** The service name every copy reports (the resource's `service.name`). */
export const SERVICE_NAME = 'devresponse-voice';

export interface TelemetryOptions {
  role: Role;
  /** The build, as VOICE_VERSION gives it. */
  version: string;
  logger: Logger;
  /** The Voice database: the edge and the runner pass it, and their SLO metrics go to the store. The parser has none. */
  db?: Kysely<VoiceDatabase>;
  /** `bun` or `node`, for the resource. Default: detected. */
  runtime?: 'bun' | 'node';
  /** How often the readers export. Default METRIC_STORE.EXPORT_INTERVAL_MS (a minute). Tests use less. */
  exportIntervalMs?: number;
  /** Where the OTLP settings are read. Default `process.env`. */
  source?: Readonly<Record<string, string | undefined>>;
}

export interface Telemetry {
  /** Whether the SLO metrics go to the metric store (edge and runner). */
  readonly store: boolean;
  /** Whether metrics and traces also go by OTLP. */
  readonly otlp: boolean;
  /** Exports what has been recorded so far, now, through every reader and span processor. */
  flush(): Promise<void>;
  /** Exports the last data, then unregisters everything: the API is a no-op again. Idempotent. */
  stop(): Promise<void>;
}

/** Whether the OTLP export is configured, for metrics and for traces. */
export function otlpConfigured(source: Readonly<Record<string, string | undefined>> = process.env): {
  metrics: boolean;
  traces: boolean;
} {
  const values = env.read(source);
  const base = values.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined;
  return {
    metrics: base || values.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT !== undefined,
    traces: base || values.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT !== undefined,
  };
}

function detectRuntime(): 'bun' | 'node' {
  return typeof process.versions.bun === 'string' ? 'bun' : 'node';
}

/**
 * Registers the SDK for this process, as the global tracer, meter and context providers, replacing any
 * registered before. Call it once at start, before any work; call `stop()` on shutdown, after the work
 * stopped, so the last minute reaches the store. Says once, at info, which parts are off.
 */
export function startTelemetry(options: TelemetryOptions): Telemetry {
  const logger = options.logger;
  const interval = options.exportIntervalMs ?? METRIC_STORE.EXPORT_INTERVAL_MS;
  const otlp = otlpConfigured(options.source);
  const resource = resourceFromAttributes({
    'service.name': SERVICE_NAME,
    'service.version': options.version,
    'voice.role': options.role,
    'voice.runtime': options.runtime ?? detectRuntime(),
  });

  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.disable();
  context.setGlobalContextManager(contextManager);

  const spanProcessors: SpanProcessor[] = otlp.traces
    ? [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })]
    : [];
  const tracerProvider = new TracerProvider({ resource, spanProcessors });
  trace.disable();
  trace.setGlobalTracerProvider(tracerProvider);

  const readers: IMetricReader[] = [];
  const store = options.db !== undefined && options.role !== 'parser';
  if (store && options.db !== undefined) {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new MetricStoreExporter({ db: options.db, logger }),
        exportIntervalMillis: interval,
        exportTimeoutMillis: Math.min(30_000, interval),
      }),
    );
  }
  if (otlp.metrics) {
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ temporalityPreference: AggregationTemporality.DELTA }),
        exportIntervalMillis: interval,
        exportTimeoutMillis: Math.min(30_000, interval),
      }),
    );
  }
  const meterProvider = readers.length > 0 ? new MeterProvider({ resource, readers }) : null;
  if (meterProvider !== null) {
    metrics.disable();
    metrics.setGlobalMeterProvider(meterProvider);
  }

  const off: string[] = [];
  if (!store) off.push('metric store (no database in this role)');
  if (!otlp.metrics) off.push('OTLP metrics (OTEL_EXPORTER_OTLP_ENDPOINT unset)');
  if (!otlp.traces) off.push('OTLP traces (OTEL_EXPORTER_OTLP_ENDPOINT unset)');
  logger.info('observability.telemetry_started', {
    role: options.role,
    store,
    otlp_metrics: otlp.metrics,
    otlp_traces: otlp.traces,
    off,
  });

  let stopping: Promise<void> | null = null;
  return {
    store,
    otlp: otlp.metrics || otlp.traces,
    async flush() {
      await Promise.all([meterProvider?.forceFlush(), tracerProvider.forceFlush()]);
    },
    stop() {
      stopping ??= (async () => {
        const results = await Promise.allSettled([meterProvider?.shutdown(), tracerProvider.shutdown()]);
        for (const result of results) {
          if (result.status === 'rejected')
            logger.warn('observability.telemetry_stop_failed', { error: result.reason });
        }
        if (meterProvider !== null && metrics.getMeterProvider() === meterProvider) metrics.disable();
        trace.disable();
        context.disable();
        contextManager.disable();
      })();
      return stopping;
    },
  };
}
