// @devresponse/voice-observability (W1-OPS, design 13.4): the OpenTelemetry SDK with Voice's own
// store of the SLO metrics and an optional OTLP export, /v1/ops/slos, the log tap, and the evaluator of
// the dead man's switches and the page rules. The server wires `startTelemetry` in every role,
// `createLogTap` on every role's logger and `startEvaluator` in each runner copy (README.md).

export {
  type AlertState,
  applyConditions,
  markPageSent,
  type OwedPage,
  owedPages,
  pageMail,
  pageSubject,
  readAlerts,
} from './alerts.ts';
export { API_CHECK_TIMEOUT_MS, type ApiCheckDeps, type ApiCheckResult, runApiChecks } from './api-checks.ts';
export {
  BURN_ALERTS,
  BURN_RUNBOOK,
  type BurnReading,
  type BurnWindow,
  burnRate,
  burnSummary,
  fastBurnCondition,
  fastBurnRule,
  readBurn,
} from './burn.ts';
export {
  collectDigest,
  DIGEST,
  type Digest,
  type DigestCount,
  type DigestDeps,
  digestMail,
  digestSubject,
  sendDigest,
} from './digest.ts';
export { env, type ObservabilityEnvValues } from './env.ts';
export {
  createEvaluator,
  EVALUATOR,
  type EvaluationRun,
  type Evaluator,
  type EvaluatorOptions,
  seriesReader,
  startEvaluator,
} from './evaluator.ts';
export {
  BREAKER_STUCK_RUNBOOK,
  DIGEST_LOG_LINES,
  DO_NOT_CALL_KEY_RUNBOOK,
  KNOWLEDGE_DELETION_OVERDUE,
  PAGED_LOG_LINES,
  SAFETY_NET_RUNBOOK,
  WATCHED_LOG_MESSAGES,
} from './log-lines.ts';
export { createLogTap, LOG_TAP, type LogTap } from './log-tap.ts';
export { COUNTED_LOG_LEVELS, OBSERVABILITY_METRICS } from './metrics.ts';
export { probeTarget } from './probe-settings.ts';
export {
  checkRecords,
  PROBE_FAILURES,
  PROBE_SCRIPT,
  type ProbeDeps,
  type ProbeFailure,
  type ProbeResult,
  type ProbeTarget,
  probeInput,
  readProbes,
  runProbe,
} from './probes.ts';
export { PROBES_LISTED_MS, routes } from './routes.ts';
export {
  type AlertCondition,
  type AlertRule,
  deadMansSwitchRule,
  type EvaluationContext,
  PAGE_RULES,
  PROBE_RUNBOOK,
  probeRule,
  RESOLVE_AFTER_MS,
  SWITCHES_RUNBOOK,
  switchCondition,
} from './rules.ts';
export {
  breakerCouldNotMoveRule,
  doNotCallUnknownKeyRule,
  logLineCondition,
  SIGNAL_WINDOW_MS,
  safetyNetCondition,
  safetyNetRule,
} from './signals.ts';
export { currentSlos, monthStart, type SloEvents, type SloReport, sloEvents, sloReport } from './slos.ts';
export {
  METRIC_STORE,
  MetricStoreExporter,
  readSeries,
  rollUpMetricStore,
  STORED_METRICS,
  type StoredSeries,
} from './store.ts';
export { jobQueueAgeMs, type OwnSwitchReports, reportOwnSwitches, walArchiveAgeMs } from './switches.ts';
export type { ObservabilityTables } from './tables.ts';
export {
  otlpConfigured,
  SERVICE_NAME,
  startTelemetry,
  type Telemetry,
  type TelemetryOptions,
} from './telemetry.ts';
export { VOLUME_RUNBOOK, volumeCondition, volumeDigestLine, volumeRule } from './volume.ts';
