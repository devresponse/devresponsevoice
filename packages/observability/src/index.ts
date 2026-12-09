// @devresponse/voice-observability (W1-OPS, design 13.4): the OpenTelemetry SDK with Voice's own
// store of the SLO metrics and an optional OTLP export, /v1/ops/slos and the log tap. The server
// wires `startTelemetry` in every role and `createLogTap` on every role's logger (README.md).

export { env, type ObservabilityEnvValues } from './env.ts';
export { createLogTap, LOG_TAP, type LogTap } from './log-tap.ts';
export { COUNTED_LOG_LEVELS, OBSERVABILITY_METRICS } from './metrics.ts';
export { routes } from './routes.ts';
export { currentSlos, monthStart, type SloEvents, type SloReport, sloEvents, sloReport } from './slos.ts';
export {
  METRIC_STORE,
  MetricStoreExporter,
  readSeries,
  rollUpMetricStore,
  STORED_METRICS,
  type StoredSeries,
} from './store.ts';
export type { ObservabilityTables } from './tables.ts';
export {
  otlpConfigured,
  SERVICE_NAME,
  startTelemetry,
  type Telemetry,
  type TelemetryOptions,
} from './telemetry.ts';
