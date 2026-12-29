// W1-OPS's own metrics (contracts telemetry.ts: "W1-OPS's own metrics ... stay in
// modules/ops/observability"). They reach the metric store like the catalog's.

import type { CounterSpec } from '@devresponse/voice-contracts';

/** The levels the log tap counts (docs/briefs QUESTIONS.md Q37). */
export const COUNTED_LOG_LEVELS = ['warn', 'error'] as const;

export const OBSERVABILITY_METRICS = {
  /**
   * Warning and error log lines, by level and message (the log tap, log-tap.ts; docs/briefs QUESTIONS.md
   * Q37). A message is a fixed text by convention (packages/core logger), and each process counts at
   * most LOG_TAP.MAX_MESSAGES distinct ones, the rest as `other`, so the metric stays bounded. It is
   * recorded through the OpenTelemetry API, not core's `countMetric`, whose `code` attributes refuse
   * spaces (QUESTIONS.md Q3).
   */
  LOG_LINES: {
    kind: 'counter',
    name: 'voice.log.lines',
    unit: '{line}',
    description: 'Warning and error log lines written by an edge or runner copy, by level and message.',
    attributes: { level: COUNTED_LOG_LEVELS, message: 'code' },
  },
} as const satisfies Record<string, CounterSpec>;
