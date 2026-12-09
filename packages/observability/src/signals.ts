// The page rules that read counts in the metric store (design 13.4 "Paging and response"; docs/briefs
// QUESTIONS.md Q37): the safety net taking calls (`safety_net` in `voice.inbound.calls`), and two
// operator alerts other packages raise as error lines with fixed messages, counted by the log tap:
// W1-SAFE's calls for numbers Voice doesn't hold, and W1-FAIL's breaker whose new work couldn't move.
//
// The messages are copied here, not imported: a package reaches another domain only through
// contracts (AGENTS.md rule 1). A test checks each against its package's source, so a renamed message
// fails here rather than going quiet (QUESTIONS.md Q9).

import { METRICS } from '@devresponse/voice-contracts';
import { OBSERVABILITY_METRICS } from './metrics.ts';
import type { AlertCondition, AlertRule, EvaluationContext } from './rules.ts';

const MINUTE_MS = 60_000;

/**
 * How far back a count fires an alert. Copies export every minute, so a line or call counted now
 * reaches the store within about two; an alert then resolves RESOLVE_AFTER_MS after it leaves this
 * window.
 */
export const SIGNAL_WINDOW_MS = 10 * MINUTE_MS;

/** The runbook of the safety net taking calls (both of its alerts). */
export const SAFETY_NET_RUNBOOK = 'docs/runbooks/safety-net-took-calls.md';

/** The runbook of a breaker whose new work couldn't move. */
export const BREAKER_STUCK_RUNBOOK = 'docs/runbooks/breaker-could-not-move.md';

/** The operator alerts a log rule pages for, by their exact message and level. */
export const PAGED_LOG_LINES = {
  /** packages/safety-net src/import.ts, ALERTS.tookUnknownCalls (briefs Q27). */
  safetyNetUnknownNumbers: {
    key: 'log:safety_net_unknown_numbers',
    level: 'error',
    message: 'safety net took calls for numbers Voice does not hold',
    owner: 'packages/safety-net',
    runbook: `${SAFETY_NET_RUNBOOK}#numbers-voice-does-not-hold`,
  },
  /** packages/failover src/alerts.ts, a breaker decision other than `switched`. */
  breakerCouldNotMove: {
    key: 'log:breaker_could_not_move',
    level: 'error',
    message: 'vendor breaker opened and new work could not move; paging the operator',
    owner: 'packages/failover',
    runbook: BREAKER_STUCK_RUNBOOK,
  },
} as const;

type PagedLogLine = (typeof PAGED_LOG_LINES)[keyof typeof PAGED_LOG_LINES];

function sum(values: readonly { value: number }[]): number {
  return values.reduce((total, one) => total + one.value, 0);
}

/** The safety net took calls in the last SIGNAL_WINDOW_MS. Calls it took because of an organization's limits don't count. */
export async function safetyNetCondition(context: EvaluationContext): Promise<AlertCondition> {
  const series = await context.series(SIGNAL_WINDOW_MS, [METRICS.INBOUND_CALLS.name]);
  const calls = sum(
    series.filter((one) => one.metric === METRICS.INBOUND_CALLS.name && one.attributes.answered_by === 'safety_net'),
  );
  return {
    key: 'safety_net:calls',
    firing: calls > 0,
    runbook: SAFETY_NET_RUNBOOK,
    summary:
      calls > 0
        ? `The safety net took ${calls} inbound call(s) in the last ${SIGNAL_WINDOW_MS / MINUTE_MS} minutes (voice.inbound.calls, answered_by safety_net): Voice didn't answer them.`
        : `The safety net took no inbound call in the last ${SIGNAL_WINDOW_MS / MINUTE_MS} minutes.`,
  };
}

/** One operator alert's error lines in the last SIGNAL_WINDOW_MS. */
export async function logLineCondition(context: EvaluationContext, line: PagedLogLine): Promise<AlertCondition> {
  const metric = OBSERVABILITY_METRICS.LOG_LINES.name;
  const series = await context.series(SIGNAL_WINDOW_MS, [metric]);
  const count = sum(
    series.filter(
      (one) => one.metric === metric && one.attributes.level === line.level && one.attributes.message === line.message,
    ),
  );
  return {
    key: line.key,
    firing: count > 0,
    runbook: line.runbook,
    summary:
      count > 0
        ? `${line.owner} logged "${line.message}" ${count} time(s) in the last ${SIGNAL_WINDOW_MS / MINUTE_MS} minutes. The lines, with their fields, are in the host's logs.`
        : `No "${line.message}" line in the last ${SIGNAL_WINDOW_MS / MINUTE_MS} minutes.`,
  };
}

/** The safety net taking calls: its count, and W1-SAFE's line for numbers Voice doesn't hold. Pages. */
export const safetyNetRule: AlertRule = {
  name: 'safety_net_took_calls',
  source: `voice.inbound.calls (answered_by safety_net) and voice.log.lines ("${PAGED_LOG_LINES.safetyNetUnknownNumbers.message}")`,
  delivery: 'page',
  runbook: SAFETY_NET_RUNBOOK,
  async evaluate(context) {
    return [
      await safetyNetCondition(context),
      await logLineCondition(context, PAGED_LOG_LINES.safetyNetUnknownNumbers),
    ];
  },
};

/** A breaker opened and its new work couldn't move (W1-FAIL's line). Pages. */
export const breakerCouldNotMoveRule: AlertRule = {
  name: 'breaker_could_not_move',
  source: `voice.log.lines ("${PAGED_LOG_LINES.breakerCouldNotMove.message}")`,
  delivery: 'page',
  runbook: BREAKER_STUCK_RUNBOOK,
  async evaluate(context) {
    return [await logLineCondition(context, PAGED_LOG_LINES.breakerCouldNotMove)];
  },
};
