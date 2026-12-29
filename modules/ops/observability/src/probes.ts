// Synthetic probe calls (design 13.4 "Detection"; docs/briefs QUESTIONS.md Q32, Q33, Q35; contracts
// Carrier.placeProbeCall, QUESTIONS.md Q270). Every 5 minutes, one at a time, the active carrier rings
// the test organization's number from a test number of the operator's own account, and runs a short
// script: a pause for the greeting, a question only the organization's knowledge document answers, a
// pause for the answer, a goodbye. Once the carrier reports the call over, the prober reads Voice's own
// records of it, as the test organization, and checks, in order:
//
//   placed -> answered -> a `calls` row -> the greeting -> the passphrase (one tool) -> the hang-up.
//
// The first check that fails is the probe's `failure` (QUESTIONS.md Q7). A probe that was never placed
// or never answered is the carrier's fault: a failed health sample on the `carrier` adapter. One that
// was answered but failed a later check is the engine's, as far as a call can tell: a failed sample on
// the `voice.inbound` engine its `calls` row names (or the active one without a row). A probe that
// passed records a passing sample on both. Samples are `probe: true` on the platform's account, so
// three failed in a row open its breaker (7.3; contracts Q195).

import {
  type AdapterLookup,
  type Carrier,
  type CarrierCallStatus,
  type HealthRecorder,
  type HealthSample,
  isVendorError,
  PROBE_CALLS,
  type ProbeCallInput,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { type Logger, newPrefixedId } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { platform } from './tables.ts';

const SECOND_MS = 1_000;

/** The probe's script and timing (QUESTIONS.md Q7). About 30 seconds once answered. */
export const PROBE_SCRIPT = {
  GREETING_PAUSE_SECONDS: 8,
  QUESTION: 'What is the probe passphrase?',
  ANSWER_PAUSE_SECONDS: 12,
  GOODBYE: 'Thank you, goodbye.',
  RING_SECONDS: 20,
  MAX_DURATION_SECONDS: 45,
  /** How often the carrier's status and Voice's records are read. */
  POLL_MS: 2 * SECOND_MS,
  /** After the carrier reports the call over, how long Voice has to record its end. */
  RECORDS_WAIT_MS: 15 * SECOND_MS,
  /** Voice's recorded end may lag the carrier's by this much (13.4 "the hang-up"). */
  HANGUP_TOLERANCE_MS: 10 * SECOND_MS,
  /** A `calls` row may start this long before the probe was placed: two machines' clocks. */
  CLOCK_SKEW_MS: 30 * SECOND_MS,
} as const;

/** The checks, in order; a failed probe's `failure` is the first that failed (QUESTIONS.md Q7). */
export const PROBE_FAILURES = [
  /** The carrier refused or failed to place the call. Carrier. */
  'not_placed',
  /** The call ended without being answered: busy, no answer, failed or canceled. Carrier. */
  'not_answered',
  /** The call didn't end within its ring and duration limits; the prober hung it up. Carrier. */
  'not_ended',
  /** No single inbound `calls` row from the test number to the test organization's number since it was placed. Engine. */
  'no_call',
  /** No agent turn before the probe's question (the greeting). Engine. */
  'no_greeting',
  /** No agent turn after the question holding the passphrase (one tool: knowledge search). Engine. */
  'no_tool_answer',
  /** Voice didn't record the call's end within HANGUP_TOLERANCE_MS of the carrier's. Engine. */
  'no_hangup',
] as const;
export type ProbeFailure = (typeof PROBE_FAILURES)[number];

const CARRIER_FAILURES: ReadonlySet<ProbeFailure> = new Set(['not_placed', 'not_answered', 'not_ended']);
const OVER: ReadonlySet<CarrierCallStatus> = new Set(['completed', 'busy', 'no_answer', 'failed', 'canceled']);

/** The probe settings (env.ts); probe calls are off while any is unset. */
export interface ProbeTarget {
  orgId: string;
  from: string;
  to: string;
  passphrase: string;
}

export interface ProbeDeps {
  db: Kysely<VoiceDatabase>;
  lookup: AdapterLookup;
  health: HealthRecorder;
  now: () => Date;
  logger: Logger;
  /** Waits; tests move their clock instead. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/** One probe call's result, as `ops.probes` keeps it and `/v1/ops/probes` shows it. */
export interface ProbeResult {
  id: string;
  placedAt: Date;
  engine: string;
  carrier: string;
  ok: boolean;
  failure: ProbeFailure | null;
  /** The agent's first turn's `at_ms`, or null without one. */
  latencyMs: number | null;
  callId: string | null;
}

/** The script a probe runs once the call is answered. */
export function probeInput(target: ProbeTarget): ProbeCallInput {
  return {
    from: target.from,
    to: target.to,
    script: [
      { kind: 'pause', seconds: PROBE_SCRIPT.GREETING_PAUSE_SECONDS },
      { kind: 'say', text: PROBE_SCRIPT.QUESTION, language: 'en' },
      { kind: 'pause', seconds: PROBE_SCRIPT.ANSWER_PAUSE_SECONDS },
      { kind: 'say', text: PROBE_SCRIPT.GOODBYE, language: 'en' },
    ],
    ringSeconds: Math.min(PROBE_CALLS.MAX_RING_SECONDS, PROBE_SCRIPT.RING_SECONDS),
    maxDurationSeconds: Math.min(PROBE_CALLS.MAX_DURATION_SECONDS, PROBE_SCRIPT.MAX_DURATION_SECONDS),
  };
}

/** Lowercase letters and digits only, single spaces: how the passphrase is looked for in a turn. */
function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

interface Turn {
  seq: number;
  speaker: string;
  text: string;
  at_ms: number;
}

interface CallRecord {
  id: string;
  engine: string;
  ended_at: Date | null;
}

/** The checks after the carrier's: Voice's records of the call (QUESTIONS.md Q7). */
export function checkRecords(input: {
  call: CallRecord | null;
  turns: readonly Turn[];
  passphrase: string;
  carrierEndedAt: Date;
}): { failure: ProbeFailure | null; latencyMs: number | null } {
  const { call, turns } = input;
  if (call === null) return { failure: 'no_call', latencyMs: null };
  const ordered = [...turns].sort((a, b) => a.seq - b.seq);
  const firstAgent = ordered.find((turn) => turn.speaker === 'agent');
  const latencyMs = firstAgent?.at_ms ?? null;
  // The question is the probe's first turn as the caller; without one (its words weren't heard),
  // every agent turn counts as after it, and the greeting is the first agent turn.
  const question = ordered.find((turn) => turn.speaker === 'caller');
  const greeting =
    question === undefined ? firstAgent : ordered.find((t) => t.speaker === 'agent' && t.seq < question.seq);
  if (greeting === undefined) return { failure: 'no_greeting', latencyMs };
  const wanted = normalize(input.passphrase);
  const answered = ordered.some(
    (turn) =>
      turn.speaker === 'agent' &&
      turn.seq > (question?.seq ?? greeting.seq) &&
      ` ${normalize(turn.text)} `.includes(` ${wanted} `),
  );
  if (!answered) return { failure: 'no_tool_answer', latencyMs };
  if (
    call.ended_at === null ||
    call.ended_at.getTime() > input.carrierEndedAt.getTime() + PROBE_SCRIPT.HANGUP_TOLERANCE_MS
  ) {
    return { failure: 'no_hangup', latencyMs };
  }
  return { failure: null, latencyMs };
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * Reads the single inbound call matching the probe, and its turns, as the test organization: a read
 * of the calls module's own tables, so it runs as that module (inModule 'calls'), in a transaction of
 * its own. Nothing else of this package reads another module's tables.
 */
async function readRecords(deps: ProbeDeps, target: ProbeTarget, placedAt: Date, until: Date) {
  return withOrg(deps.db, target.orgId, (tx) =>
    inModule(tx, 'calls', async (q) => {
      const calls = await q
        .selectFrom('calls.calls')
        .select(['id', 'engine', 'ended_at'])
        .where('direction', '=', 'inbound')
        .where('from_number', '=', target.from)
        .where('to_number', '=', target.to)
        .where('started_at', '>=', new Date(placedAt.getTime() - PROBE_SCRIPT.CLOCK_SKEW_MS))
        .where('started_at', '<=', until)
        .limit(2)
        .execute();
      if (calls.length !== 1 || calls[0] === undefined) return { call: null, turns: [] as Turn[] };
      const call = calls[0];
      const turns = await q
        .selectFrom('calls.turns')
        .select(['seq', 'speaker', 'text', 'at_ms'])
        .where('call_id', '=', call.id)
        .orderBy('seq')
        .execute();
      return { call: { id: call.id, engine: call.engine, ended_at: call.ended_at }, turns };
    }),
  );
}

/**
 * Places one probe call and follows it to the end; records the result and its health samples.
 * Returns null when the active carrier can't place probe calls (probe calls are then off). Throws only
 * when the result can't be saved.
 */
export async function runProbe(deps: ProbeDeps, target: ProbeTarget): Promise<ProbeResult | null> {
  const carrier = deps.lookup.adapterFor('carrier');
  if (carrier.placeProbeCall === undefined || carrier.probeCallStatus === undefined) {
    deps.logger.warn('observability.probe_unsupported', { carrier: carrier.id });
    return null;
  }
  const sleep = deps.sleep ?? ((ms: number) => defaultSleep(ms, deps.signal));
  const activeEngine = deps.lookup.adapterFor('voice.inbound').id;
  const placedAt = deps.now();
  const input = probeInput(target);
  const result: ProbeResult = {
    id: newPrefixedId('prb', placedAt.getTime()),
    placedAt,
    engine: activeEngine,
    carrier: carrier.id,
    ok: false,
    failure: null,
    latencyMs: null,
    callId: null,
  };
  let carrierFailure: VendorFailureKind = 'unavailable';

  const failure = await (async (): Promise<ProbeFailure | null> => {
    let carrierCallId: string;
    try {
      ({ carrierCallId } = await (carrier as Required<Pick<Carrier, 'placeProbeCall'>>).placeProbeCall(input));
    } catch (error) {
      if (isVendorError(error)) carrierFailure = error.kind;
      deps.logger.warn('observability.probe_not_placed', { carrier: carrier.id, error });
      return 'not_placed';
    }
    const deadline = placedAt.getTime() + (input.ringSeconds + input.maxDurationSeconds + 30) * SECOND_MS;
    let status: CarrierCallStatus = 'queued';
    for (;;) {
      if (deps.signal?.aborted) break;
      try {
        status = (await (carrier as Required<Pick<Carrier, 'probeCallStatus'>>).probeCallStatus(carrierCallId)).status;
      } catch (error) {
        deps.logger.warn('observability.probe_status_failed', { carrier: carrier.id, error });
      }
      if (OVER.has(status)) break;
      if (deps.now().getTime() >= deadline) break;
      await sleep(PROBE_SCRIPT.POLL_MS);
    }
    const endedAt = deps.now();
    if (!OVER.has(status)) {
      await carrier.hangUp(carrierCallId).catch(() => {});
      carrierFailure = 'timeout';
      return 'not_ended';
    }
    // Only `completed` means it was answered and then ended: busy, no answer, failed and canceled
    // are the carrier's.
    if (status !== 'completed') return 'not_answered';

    // The carrier says it's over: give Voice a moment to record the end, then check its records.
    const recordsDeadline = endedAt.getTime() + PROBE_SCRIPT.RECORDS_WAIT_MS;
    for (;;) {
      const records = await readRecords(
        deps,
        target,
        placedAt,
        new Date(endedAt.getTime() + PROBE_SCRIPT.CLOCK_SKEW_MS),
      );
      if (records.call !== null) {
        result.callId = records.call.id;
        result.engine = records.call.engine;
      }
      const checked = checkRecords({ ...records, passphrase: target.passphrase, carrierEndedAt: endedAt });
      result.latencyMs = checked.latencyMs;
      const waiting = records.call === null || records.call.ended_at === null;
      if (!waiting || deps.now().getTime() >= recordsDeadline || deps.signal?.aborted) return checked.failure;
      await sleep(PROBE_SCRIPT.POLL_MS);
    }
  })();

  result.failure = failure;
  result.ok = failure === null;
  await recordSamples(deps, result, carrierFailure);
  await platform(deps.db, (q) =>
    q
      .insertInto('ops.probes')
      .values({
        id: result.id,
        placed_at: result.placedAt,
        engine: result.engine,
        carrier: result.carrier,
        ok: result.ok,
        failure: result.failure,
        latency_ms: result.latencyMs,
        call_id: result.callId,
      })
      .execute(),
  );
  return result;
}

async function recordSamples(deps: ProbeDeps, result: ProbeResult, carrierFailure: VendorFailureKind) {
  const at = deps.now();
  const latencyMs = Math.max(0, at.getTime() - result.placedAt.getTime());
  const base = { account: { kind: 'default' as const }, latencyMs, probe: true, at };
  const samples: HealthSample[] = [];
  if (result.failure === null) {
    samples.push({ ...base, dependency: 'carrier', adapter: result.carrier, ok: true });
    samples.push({ ...base, dependency: 'voice.inbound', adapter: result.engine, ok: true });
  } else if (CARRIER_FAILURES.has(result.failure)) {
    samples.push({ ...base, dependency: 'carrier', adapter: result.carrier, ok: false, failure: carrierFailure });
  } else {
    samples.push({ ...base, dependency: 'voice.inbound', adapter: result.engine, ok: false, failure: 'unavailable' });
  }
  for (const sample of samples) {
    try {
      await deps.health.record(sample);
    } catch (error) {
      deps.logger.warn('observability.health_record_failed', { dependency: sample.dependency, error });
    }
  }
}

/** The probe calls placed since `since`, newest first (`GET /v1/ops/probes`; the rules). */
export async function readProbes(db: Kysely<VoiceDatabase>, since: Date): Promise<ProbeResult[]> {
  const rows = await platform(db, (q) =>
    q
      .selectFrom('ops.probes')
      .selectAll()
      .where('placed_at', '>=', since)
      .orderBy('placed_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  );
  return rows.map((row) => ({
    id: row.id,
    placedAt: row.placed_at,
    engine: row.engine,
    carrier: row.carrier,
    ok: row.ok,
    failure: row.failure as ProbeFailure | null,
    latencyMs: row.latency_ms,
    callId: row.call_id,
  }));
}
