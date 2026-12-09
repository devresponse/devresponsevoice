// The alert rules, as code (design 13.4 "Paging and response"; docs/briefs/W1-OPS.md, "The rules, as
// code"). Each rule names what it reads, whether it pages or goes to the daily digest, and its
// runbook. They page only when callers are affected; everything else goes to the digest.
//
// A page rule gives the evaluator conditions, one per alert key; the evaluator keeps each alert's
// state (alerts.ts) and sends a page when it fires and when it resolves.

import { DEAD_MANS_SWITCH_NAMES, DEAD_MANS_SWITCHES, type DeadMansSwitchName } from '@devresponse/voice-contracts';
import type { DeadMansSwitchReport } from '@devresponse/voice-db';

const MINUTE_MS = 60_000;

/** What every rule may read on one evaluator run. Later rules add their sources here. */
export interface EvaluationContext {
  now: Date;
  /** When any evaluator first ran on this database (a switch with no report waits this long). */
  firstRunAt: Date;
  /** Every switch's newest report, timed by the database's clock. */
  switches: readonly DeadMansSwitchReport[];
  /** Switches this environment doesn't run (OBSERVABILITY_SWITCHES_OFF). */
  switchesOff: ReadonlySet<DeadMansSwitchName>;
}

/** One alert's condition on this run. */
export interface AlertCondition {
  /** Stable for one alert: the page's subject and the state row's key, such as `switch:job_queue`. */
  key: string;
  firing: boolean;
  /** What the page says fired: codes, names, counts and times only, never a caller's data (12). */
  summary: string;
  /** The runbook, when it differs from the rule's: a repository path with an optional `#anchor`. */
  runbook?: string;
}

export interface AlertRule {
  /** The rule's name, as alert rows record it. */
  name: string;
  /** What it reads. */
  source: string;
  /** `page`: a person, at once (callers affected). `digest`: the daily digest. */
  delivery: 'page' | 'digest';
  /** The runbook a page names: a repository path, with an optional `#anchor`. */
  runbook: string;
  evaluate(context: EvaluationContext): Promise<AlertCondition[]> | AlertCondition[];
}

/** An alert resolves after its condition has been false this long in a row (docs/briefs QUESTIONS.md Q34). */
export const RESOLVE_AFTER_MS = 5 * MINUTE_MS;

/** The runbook of the dead man's switches; each switch has a section, `#<name>`. */
export const SWITCHES_RUNBOOK = 'docs/runbooks/dead-mans-switches.md';

function minutes(ms: number): string {
  if (ms < 2 * 60 * MINUTE_MS) return `${Math.round(ms / MINUTE_MS)} min`;
  return `${(ms / (60 * MINUTE_MS)).toFixed(1)} h`;
}

/** Whether one switch fires, and why (13.4 "Dead man's switches"; contracts DEAD_MANS_SWITCHES). */
export function switchCondition(
  name: DeadMansSwitchName,
  report: DeadMansSwitchReport | undefined,
  context: Pick<EvaluationContext, 'now' | 'firstRunAt'>,
): AlertCondition {
  const spec = DEAD_MANS_SWITCHES[name];
  const key = `switch:${name}`;
  const runbook = `${SWITCHES_RUNBOOK}#${name.replaceAll('_', '-')}`;
  if (report === undefined) {
    const waited = context.now.getTime() - context.firstRunAt.getTime();
    const firing = waited >= spec.staleAfterMs;
    return {
      key,
      firing,
      runbook,
      summary: firing
        ? `The ${name} switch (${spec.owner}) has never reported, ${minutes(waited)} after the evaluator first ran; it should report every ${minutes(spec.everyMs)}.`
        : `The ${name} switch has not reported yet.`,
    };
  }
  if (report.sinceMs > spec.staleAfterMs) {
    return {
      key,
      firing: true,
      runbook,
      summary: `The ${name} switch (${spec.owner}) last reported ${minutes(report.sinceMs)} ago, at ${report.reportedAt.toISOString()}; it fires past ${minutes(spec.staleAfterMs)}. The work it watches has stopped.`,
    };
  }
  if (spec.maxAgeMs !== null && report.ageMs > spec.maxAgeMs) {
    return {
      key,
      firing: true,
      runbook,
      summary: `The ${name} switch (${spec.owner}) reports ${minutes(report.ageMs)} for the oldest thing waiting, past its ${minutes(spec.maxAgeMs)}. The work runs but falls behind.`,
    };
  }
  return {
    key,
    firing: false,
    runbook,
    summary: `The ${name} switch reported ${minutes(report.sinceMs)} ago, age ${minutes(report.ageMs)}.`,
  };
}

/** A dead man's switch fired: every switch of 13.4 but those the environment leaves out. Pages. */
export const deadMansSwitchRule: AlertRule = {
  name: 'dead_mans_switch',
  source: "dead_mans_switches (packages/db readDeadMansSwitches) against the contracts' DEAD_MANS_SWITCHES",
  delivery: 'page',
  runbook: SWITCHES_RUNBOOK,
  evaluate(context) {
    const byName = new Map(context.switches.map((report) => [report.name, report]));
    return DEAD_MANS_SWITCH_NAMES.filter((name) => !context.switchesOff.has(name)).map((name) =>
      switchCondition(name, byName.get(name), context),
    );
  },
};

/** Every page rule, in the order the evaluator applies them. */
export const PAGE_RULES: readonly AlertRule[] = [deadMansSwitchRule];
