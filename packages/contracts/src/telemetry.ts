// What Voice measures for operations (design 13.4; 20.5 W1-OPS): the metrics behind each SLO, the SLOs
// themselves, and the dead man's switches. Packages record the metrics through core's helpers
// (`countMetric`, `recordDuration`; packages/core src/metrics.ts) and report their switch through
// packages/db's `reportDeadMansSwitch`. W1-OPS registers the OpenTelemetry SDK and its exporters, keeps
// what `/v1/ops/slos` needs, and turns the SLOs and switches into pages and the daily digest. Readings:
// QUESTIONS.md Q269.
//
// Attributes are low-cardinality codes only: never an organization, call or caller ID, a number, a
// name or words (12), so a metric costs the same with one organization or ten thousand.

import { DELETION_AND_BACKUPS, SLO_TARGETS } from './constants.ts';
import { TOOL_NAMES } from './tools.ts';

/** An attribute's allowed values: a closed list, or `code` for an adapter ID or similar code. */
export type MetricAttributeValues = readonly string[] | 'code';

/** The pattern a `code` attribute's value must match: lowercase, no spaces, at most 64 characters. */
export const METRIC_CODE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

interface MetricSpecBase {
  /** The instrument's name, `voice.<area>.<what>` (OpenTelemetry semantic naming). */
  name: string;
  unit: string;
  description: string;
  /** Every attribute a data point carries, with its allowed values. */
  attributes: Readonly<Record<string, MetricAttributeValues>>;
}

export interface CounterSpec extends MetricSpecBase {
  kind: 'counter';
}

export interface HistogramSpec extends MetricSpecBase {
  kind: 'histogram';
  /** Bucket boundaries, ascending. Each latency SLO's threshold is one of them, so its share is exact. */
  boundaries: readonly number[];
}

export type MetricSpec = CounterSpec | HistogramSpec;

/** The values a data point of `S` carries: one per attribute, from its list (any code for `code`). */
export type MetricAttributes<S extends MetricSpec> = {
  readonly [K in keyof S['attributes']]: S['attributes'][K] extends readonly (infer V)[] ? V : string;
};

/**
 * Bucket boundaries for every latency, in milliseconds. They hold each latency SLO's threshold
 * (SLO_TARGETS: 300, 800, 1,500 and 2,000 ms), so the share of events at or under it is counted, not
 * interpolated.
 */
export const LATENCY_BOUNDARIES_MS = [
  25, 50, 100, 200, 300, 400, 500, 650, 800, 1_000, 1_250, 1_500, 2_000, 3_000, 5_000, 10_000, 30_000,
] as const;

/**
 * A caller who hangs up this soon after Voice accepts the call, before any of the agent's audio, is
 * counted as `caller_left`: the first-audio SLO's own threshold, inside which the agent was still on time.
 */
export const INBOUND_CALLER_LEFT_WITHIN_MS = SLO_TARGETS.FIRST_AGENT_AUDIO_P95_MS;

/** Who answered an inbound call (`voice.inbound.calls`). */
export const INBOUND_ANSWERED_BY = [
  /** The agent's audio reached the caller. Recorded by W1-RUN when it finishes the call. */
  'agent',
  /**
   * The caller hung up before any of the agent's audio, within INBOUND_CALLER_LEFT_WITHIN_MS of Voice
   * accepting the call, so nobody can tell whether the agent would have answered. Recorded by W1-RUN.
   * Counted in neither availability SLO.
   */
  'caller_left',
  /**
   * Voice accepted the call and it ended without any of the agent's audio any other way: the engine
   * failed, or the caller waited longer than INBOUND_CALLER_LEFT_WITHIN_MS. Recorded by W1-RUN.
   */
  'nobody',
  /** The safety net took it because Voice couldn't. Recorded by W1-SAFE's import, per call item. */
  'safety_net',
  /**
   * Call setup passed it to the safety net on purpose, for the organization's limits (IN-7; briefs
   * QUESTIONS.md Q27). Recorded by W1-SAFE's import. Counted in neither availability SLO.
   */
  'safety_net_limits',
] as const;
export type InboundAnsweredBy = (typeof INBOUND_ANSWERED_BY)[number];

/**
 * The metrics other packages record (13.4 "SLOs"). One data point per event, as each description
 * says; W1-OPS's own metrics (probes, its evaluator's heartbeat) stay in modules/ops/observability.
 */
export const METRICS = {
  INBOUND_CALLS: {
    kind: 'counter',
    name: 'voice.inbound.calls',
    unit: '{call}',
    description:
      'Inbound calls, one when each call\'s outcome is known, by who answered it (13.4: "answered by an agent or by the safety net", "answered by an agent"). Outbound calls are not counted.',
    attributes: { answered_by: INBOUND_ANSWERED_BY },
  },
  CALL_SETUP_DURATION: {
    kind: 'histogram',
    name: 'voice.call_setup.duration',
    unit: 'ms',
    description:
      "From the call-setup webhook's arrival to Voice's answer to the engine, once per incoming call (a webhook repeated for a call already answered isn't another): `accepted` when the call goes to the agent, `rejected` when Voice turns it away on purpose (limits, a number it doesn't serve, a blocked caller), `failed` when it couldn't answer. Recorded by W1-SETUP.",
    attributes: { outcome: ['accepted', 'rejected', 'failed'] },
    boundaries: LATENCY_BOUNDARIES_MS,
  },
  TOOL_DURATION: {
    kind: 'histogram',
    name: 'voice.tool.duration',
    unit: 'ms',
    description:
      "From a tool call's arrival to its answer, whether the answer is a result or an error (10.3). Recorded by W1-TOOLS's dispatcher, for the tool routes and the runner alike.",
    attributes: { tool: TOOL_NAMES, outcome: ['ok', 'error'] },
    boundaries: LATENCY_BOUNDARIES_MS,
  },
  FIRST_AGENT_AUDIO: {
    kind: 'histogram',
    name: 'voice.call.first_agent_audio',
    unit: 'ms',
    description:
      "From the moment Voice accepts an inbound call to the first of the agent's audio the engine reports (its first `audio-level` or `said` event from the agent), on inbound calls only. Recorded by W1-RUN; `engine` is the voice engine adapter's ID.",
    attributes: { engine: 'code' },
    boundaries: LATENCY_BOUNDARIES_MS,
  },
  EVENTS_STREAM_LAG: {
    kind: 'histogram',
    name: 'voice.events.stream_lag',
    unit: 'ms',
    description:
      "From an event's time (`events.at`, its transaction's time) to its write on an open stream, once per event and stream it is written to: `org` for an organization's stream, `ops` for the operator's. Events replayed after a reconnect (`Last-Event-ID`) aren't counted: they are old by design. Recorded by W1-EVT.",
    attributes: { stream: ['org', 'ops'] },
    boundaries: LATENCY_BOUNDARIES_MS,
  },
} as const satisfies Record<string, MetricSpec>;

export type MetricKey = keyof typeof METRICS;

/**
 * An SLO, measured as the share of good events among those counted over the calendar month (13.4):
 * for a latency SLO, the events at or under its threshold. The error budget is `1 - target` of the
 * counted events; `/v1/ops/slos` reports `actual` and the share of the budget left.
 */
export interface SloSpec {
  /** The name `/v1/ops/slos` shows. */
  name: string;
  /** The design's row in 13.4. */
  design: string;
  target: number;
  metric: string;
  /** Counted: data points with these attribute values (every one when absent). */
  counted?: Readonly<Record<string, readonly string[]>>;
  /** Good, among those counted: these attribute values (availability SLOs). */
  good?: Readonly<Record<string, readonly string[]>>;
  /** Good, among those counted: at or under this many milliseconds (latency SLOs). */
  thresholdMs?: number;
}

/** The share of events a "p95 under" SLO must keep under its threshold. */
export const LATENCY_SLO_SHARE = 0.95;

const ANSWERED_COUNTED = { answered_by: ['agent', 'nobody', 'safety_net'] } as const;

/** The six SLOs of 13.4, in its order. */
export const SLOS = [
  {
    name: 'inbound_answered',
    design: 'Inbound calls answered by an agent or by the safety net: 99.9% a month',
    target: SLO_TARGETS.INBOUND_ANSWERED_RATIO,
    metric: METRICS.INBOUND_CALLS.name,
    counted: ANSWERED_COUNTED,
    good: { answered_by: ['agent', 'safety_net'] },
  },
  {
    name: 'inbound_answered_by_agent',
    design: 'Inbound calls answered by an agent: 99.5% a month',
    target: SLO_TARGETS.INBOUND_ANSWERED_BY_AGENT_RATIO,
    metric: METRICS.INBOUND_CALLS.name,
    counted: ANSWERED_COUNTED,
    good: { answered_by: ['agent'] },
  },
  {
    name: 'call_setup_accepted',
    design: 'Call-setup webhook accepted: p95 under 300 ms',
    target: LATENCY_SLO_SHARE,
    metric: METRICS.CALL_SETUP_DURATION.name,
    counted: { outcome: ['accepted'] },
    thresholdMs: SLO_TARGETS.CALL_SETUP_P95_MS,
  },
  {
    name: 'tool_answer',
    design: 'Tool answer: p95 under 800 ms',
    target: LATENCY_SLO_SHARE,
    metric: METRICS.TOOL_DURATION.name,
    thresholdMs: SLO_TARGETS.TOOL_ANSWER_P95_MS,
  },
  {
    name: 'first_agent_audio',
    design: 'First agent audio after the call is answered: p95 under 1.5 s',
    target: LATENCY_SLO_SHARE,
    metric: METRICS.FIRST_AGENT_AUDIO.name,
    thresholdMs: SLO_TARGETS.FIRST_AGENT_AUDIO_P95_MS,
  },
  {
    name: 'events_stream_lag',
    design: 'Events stream lag: p95 under 2 s',
    target: LATENCY_SLO_SHARE,
    metric: METRICS.EVENTS_STREAM_LAG.name,
    thresholdMs: SLO_TARGETS.EVENTS_STREAM_LAG_P95_MS,
  },
] as const satisfies readonly SloSpec[];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * A dead man's switch (13.4): its owner reports it with packages/db's `reportDeadMansSwitch`, and
 * W1-OPS pages when the newest report is older than `staleAfterMs` (the work stopped) or reports an
 * age past `maxAgeMs` (the work runs but falls behind).
 */
export interface DeadMansSwitchSpec {
  /** The work package whose code reports it. */
  owner: string;
  /** What each report says: 0 for a beat, or the age of the oldest thing waiting, in milliseconds. */
  reports: string;
  /** How often its owner reports, at most once a minute. */
  everyMs: number;
  /** It fires when no report came for this long. */
  staleAfterMs: number;
  /** It fires when a report's age passes this; null for a beat, whose age is always 0. */
  maxAgeMs: number | null;
}

/** The eight dead man's switches of 13.4, by name. Thresholds are readings (QUESTIONS.md Q269). */
export const DEAD_MANS_SWITCHES = {
  job_queue: {
    owner: 'W1-OPS',
    reports: "pg-boss's queue age: the wait of the oldest job ready to run, across queues (`jobs.metrics()`)",
    everyMs: MINUTE_MS,
    staleAfterMs: 5 * MINUTE_MS,
    maxAgeMs: 10 * MINUTE_MS,
  },
  lease_sweeper: {
    owner: 'W1-RUN',
    reports: "a beat after a runner copy's sweep, at most once a minute per copy",
    everyMs: MINUTE_MS,
    staleAfterMs: 5 * MINUTE_MS,
    maxAgeMs: null,
  },
  wal_archive: {
    owner: 'W1-OPS',
    reports: "the age of WAL-G's last archived segment (`pg_stat_archiver.last_archived_time`)",
    everyMs: MINUTE_MS,
    staleAfterMs: 5 * MINUTE_MS,
    maxAgeMs: 5 * MINUTE_MS,
  },
  safety_net_map: {
    owner: 'W1-SAFE',
    reports: "the age of the oldest account's map confirmed at Twilio (`safety_net_accounts.map_checked_at`)",
    everyMs: MINUTE_MS,
    staleAfterMs: 5 * MINUTE_MS,
    maxAgeMs: 10 * MINUTE_MS,
  },
  search_outbox: {
    owner: 'W1-KNOW',
    reports: "the age of the search index outbox's oldest row",
    everyMs: MINUTE_MS,
    staleAfterMs: 5 * MINUTE_MS,
    maxAgeMs: 15 * MINUTE_MS,
  },
  queued_document: {
    owner: 'W1-KNOW',
    reports: 'the wait of the oldest document queued for processing',
    everyMs: MINUTE_MS,
    staleAfterMs: 5 * MINUTE_MS,
    maxAgeMs: 30 * MINUTE_MS,
  },
  storage_reconciler: {
    owner: 'W1-KNOW',
    reports: "a beat after the daily drift job's every organization ran, the storage reconciliation with it",
    everyMs: DAY_MS,
    staleAfterMs: 26 * HOUR_MS,
    maxAgeMs: null,
  },
  backups: {
    owner: 'W1-INFRA',
    reports:
      'the age of the oldest base backup kept, after each successful daily backup and its `wal-g delete` (from the Postgres image, by SQL)',
    everyMs: DAY_MS,
    staleAfterMs: 26 * HOUR_MS,
    // "Any backup older than 30 days" (13.4): past the 30 days any minute of which can be restored, the
    // base backup the oldest minute needs can be a day older (infra QUESTIONS.md Q1, Q9), and the
    // daily delete runs a day apart.
    maxAgeMs: (DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS + 2) * DAY_MS,
  },
} as const satisfies Record<string, DeadMansSwitchSpec>;

export type DeadMansSwitchName = keyof typeof DEAD_MANS_SWITCHES;

/** Every switch name, in 13.4's order. */
export const DEAD_MANS_SWITCH_NAMES = Object.keys(DEAD_MANS_SWITCHES) as DeadMansSwitchName[];

/**
 * The database volume's page (13.4 "Detection"; docs/briefs/QUESTIONS.md Q44, decided by Yuri on
 * 9 December 2026). The Postgres image reports what its volume holds every round of its backup loop,
 * with the volume's size, `VOICE_VOLUME_BYTES` (packages/db `volume_reports`). W1-OPS pages while the
 * newest report is at `pageAtShare` of the size or more. With no size, or no report for
 * `staleAfterMs`, nothing pages and the digest says why: a Postgres that stopped can't report, and the
 * paging tool's heartbeat check pages for it.
 */
export const DATABASE_VOLUME = {
  /** The volume's name in `volume_reports`. */
  volume: 'postgres',
  owner: 'W1-INFRA',
  /** The backup loop's round (`VOICE_BACKUP_CHECK_SECONDS`, 600 by default). */
  everyMs: 10 * MINUTE_MS,
  staleAfterMs: HOUR_MS,
  pageAtShare: 0.8,
} as const;
