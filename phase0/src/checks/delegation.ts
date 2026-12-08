// Design 19, row 3: "Responses vs client delegation: time from the question to the first audio of the
// answer" (client delegation only if at least 300 ms faster at the median).
// How: one Out-A call per mode. The operator asks the same question aloud several times; the agent is
// told to delegate it. Under client delegation the script answers each session.delegation.created at
// once with a fixed fact; under Responses delegation OpenAI's own Responses run answers from the same
// fact. Each sample is the time from session.delegation.created to the answer's first audio, and also
// from the caller's last transcript before the delegation to that audio. The answer's audio is the
// first after the vendor acknowledged the script's answer (client) or after the first response.event of
// the delegation (Responses): audio before that may be filler. A delegation that arrives while the
// agent is still speaking is printed but left out of the medians.

import { type Check, type CheckContext, flag } from '../context.ts';
import { str } from '../http.ts';
import type { LiveEvent } from '../openai-live.ts';
import { median } from '../report.ts';
import {
  AUDIO_OUT,
  CALL_TIMING,
  type CallTiming,
  choiceFlag,
  LIVE_CALL_NEEDS,
  numberFlag,
  requireAnswered,
  round,
  runTestCall,
  TEST_INSTRUCTIONS,
  TRANSCRIPT_IN,
  testSession,
} from './live-common.ts';

const ROW = 'Responses vs client delegation: time from the question to the first audio of the answer';
const DELEGATED = 'session.delegation.created';
const QUESTION = 'What are your opening hours?';
const FACT = 'The opening hours are nine in the morning to five in the afternoon, Monday to Friday.';
/** The design's rule: client delegation only if at least this much faster at the median. */
export const CLIENT_MUST_WIN_BY_MS = 300;
export const MIN_SAMPLES = 3;

const MODES = ['client', 'responses'] as const;
type Mode = (typeof MODES)[number];

export interface DelegationTiming extends CallTiming {
  /** How long to wait for the operator's next question to be delegated. */
  questionMs: number;
  /** How long to wait for the answer's audio after the last delegation. */
  audioMs: number;
  /** Agent audio this soon before a delegation means the agent was still speaking. */
  speakingMs: number;
}
export const SPEAKING_MS = 500;
export const DELEGATION_TIMING: DelegationTiming = {
  ...CALL_TIMING,
  questionMs: 45_000,
  audioMs: 20_000,
  speakingMs: SPEAKING_MS,
};

const ACKNOWLEDGED = 'session.commentary.appended';
const RESPONSE_EVENT = 'response.event';
type Anchor = typeof ACKNOWLEDGED | typeof RESPONSE_EVENT | typeof DELEGATED;

/**
 * The event_id the script gives the commentary that answers a delegation, so that the vendor's
 * session.commentary.appended (which names it in client_event_id) can be matched to the delegation.
 */
export function commentaryEventId(delegationId: string): string {
  return `p0_commentary_${delegationId}`;
}

export interface DelegationSample {
  target: string;
  /**
   * session.delegation.created to the first agent audio after it. That audio may be the end of what
   * the agent was saying, or an acknowledgement ("let me check"), and not the answer.
   */
  toFirstAudioMs: number | null;
  /**
   * The event after which audio counts as the answer: the acknowledgement of the script's commentary
   * (client), the first response.event of the delegation (Responses), or the delegation event itself
   * when a client delegation was never acknowledged. Null when a Responses delegation had no
   * response.event, so the sample is not counted.
   */
  anchor: Anchor | null;
  /** session.delegation.created to the first agent audio after the anchor: the sample the rule uses. */
  toAudioMs: number | null;
  /** The caller's last transcript before the delegation to that same audio. */
  fromQuestionMs: number | null;
  /** Agent audio was arriving just before the delegation (half a second, by default): left out of the medians. */
  alreadySpeaking: boolean;
}

/** The samples in a call's events, in order. Events are compared by position, times by arrival. */
export function delegationSamples(events: readonly LiveEvent[], speakingMs: number = SPEAKING_MS): DelegationSample[] {
  const samples: DelegationSample[] = [];
  let previous = -1;
  events.forEach((event, at) => {
    if (event.type !== DELEGATED) return;
    let next = events.findIndex((e, i) => i > at && e.type === DELEGATED);
    if (next === -1) next = events.length;
    const target = str(event.raw, 'delegation', 'target') ?? 'absent';
    const id = str(event.raw, 'delegation', 'id');
    /** The first matching event after position `from` and before the next delegation, or -1. */
    const within = (match: (e: LiveEvent) => boolean, from: number): number =>
      events.findIndex((e, i) => i > from && i < next && match(e));
    let anchor: Anchor | null = DELEGATED;
    let anchorAt = at;
    if (target === 'responses') {
      anchorAt = id === undefined ? -1 : within((e) => e.type === RESPONSE_EVENT && e.raw.delegation_id === id, at);
      anchor = anchorAt === -1 ? null : RESPONSE_EVENT;
    } else if (id !== undefined) {
      const acknowledged = within(
        (e) => e.type === ACKNOWLEDGED && e.raw.client_event_id === commentaryEventId(id),
        at,
      );
      if (acknowledged !== -1) {
        anchor = ACKNOWLEDGED;
        anchorAt = acknowledged;
      }
    }
    const firstAudio = events[within((e) => e.type === AUDIO_OUT, at)];
    const audio = anchorAt === -1 ? undefined : events[within((e) => e.type === AUDIO_OUT, anchorAt)];
    // Only transcripts since the previous delegation belong to this question.
    const question = events.slice(previous + 1, at).findLast((e) => e.type === TRANSCRIPT_IN);
    samples.push({
      target,
      toFirstAudioMs: firstAudio === undefined ? null : firstAudio.ms - event.ms,
      anchor,
      toAudioMs: audio === undefined ? null : audio.ms - event.ms,
      fromQuestionMs: audio === undefined || question === undefined ? null : audio.ms - question.ms,
      alreadySpeaking: events.slice(0, at).some((e) => e.type === AUDIO_OUT && e.ms >= event.ms - speakingMs),
    });
    previous = at;
  });
  return samples;
}

/** The samples the medians and the rule may use: not the ones taken while the agent was speaking. */
export function counted(samples: readonly DelegationSample[]): DelegationSample[] {
  return samples.filter((sample) => !sample.alreadySpeaking);
}

export interface DelegationVerdict {
  choice: 'client' | 'responses' | 'undecided';
  detail: string;
}

/** The design's rule over one kind of sample from each mode. */
export function decide(client: readonly number[], responses: readonly number[]): DelegationVerdict {
  const c = median(client);
  const r = median(responses);
  if (c === null || r === null || client.length < MIN_SAMPLES || responses.length < MIN_SAMPLES)
    return {
      choice: 'undecided',
      detail: `not enough to decide: ${client.length} client and ${responses.length} Responses sample(s), and each mode needs at least ${MIN_SAMPLES}`,
    };
  const gain = r - c;
  const medians = `median ${round(c)} ms under client delegation and ${round(r)} ms under Responses delegation`;
  return gain >= CLIENT_MUST_WIN_BY_MS
    ? {
        choice: 'client',
        detail: `${medians}: client delegation is ${round(gain)} ms faster, at least ${CLIENT_MUST_WIN_BY_MS} ms, so the rule picks client delegation`,
      }
    : {
        choice: 'responses',
        detail: `${medians}: client delegation is ${round(gain)} ms faster, under ${CLIENT_MUST_WIN_BY_MS} ms, so the rule keeps Responses delegation`,
      };
}

function numbers(values: ReadonlyArray<number | null>): number[] {
  return values.filter((value): value is number => value !== null);
}

async function runMode(
  ctx: CheckContext,
  mode: Mode,
  questions: number,
  responsesModel: string,
  timing: DelegationTiming,
): Promise<DelegationSample[]> {
  const item = `${ROW} (${mode} delegation)`;
  const delegation =
    mode === 'client'
      ? { type: 'client' }
      : {
          type: 'responses',
          responses: {
            model: responsesModel,
            instructions: `Answer in one short sentence, from this fact only: ${FACT}`,
          },
        };
  const outcome = await runTestCall(
    ctx,
    {
      item,
      channel: mode,
      session: testSession({
        instructions: `${TEST_INSTRUCTIONS} You do not know the opening hours. Every time the caller asks about opening hours, delegate the question; never answer it from memory.`,
        opening: 'Hello, this is an automated test call. Please ask me about the opening hours.',
        delegation,
      }),
    },
    // The cap must outlast every question's wait.
    { ...timing, capMs: Math.max(timing.capMs, timing.answerMs + questions * timing.questionMs + timing.audioMs) },
    async (call) => {
      const side = call.sideband;
      if ((await requireAnswered(ctx, item, call, timing)) === null) return;
      ctx.say(`  Ask aloud, ${questions} times, waiting for each answer to finish: "${QUESTION}"`);
      const handled = new Set<LiveEvent>();
      let last: LiveEvent | null = null;
      while (handled.size < questions) {
        const created = await side.waitFor((e) => e.type === DELEGATED && !handled.has(e), timing.questionMs);
        if (created === null) {
          ctx.say(`  No delegation arrived within ${round(timing.questionMs / 1000)} s: ending the call.`);
          break;
        }
        handled.add(created);
        last = created;
        const id = str(created.raw, 'delegation', 'id');
        // Answer before anything else: the wait for this answer is what the row measures.
        if (mode === 'client' && str(created.raw, 'delegation', 'target') === 'client' && id !== undefined)
          side.send({
            type: 'session.commentary.append',
            event_id: commentaryEventId(id),
            delegation_id: id,
            content: FACT,
          });
        ctx.say(`  Question ${handled.size} of ${questions} was delegated.`);
      }
      // The last answer's audio: the first after its acknowledgement or its response.event.
      if (last !== null)
        await side.waitFor(() => (delegationSamples(side.events).at(-1)?.toAudioMs ?? null) !== null, timing.audioMs);
    },
  );
  if (outcome.call === null) return [];
  const samples = delegationSamples(outcome.call.sideband.events, timing.speakingMs);
  samples.forEach((sample, i) => {
    const first =
      sample.toFirstAudioMs === null
        ? 'no agent audio followed session.delegation.created'
        : `${round(sample.toFirstAudioMs)} ms from session.delegation.created to the first agent audio after it`;
    const anchored =
      sample.anchor === null
        ? 'no response.event for this delegation arrived, so the answer could not be told from filler: not counted'
        : sample.toAudioMs === null
          ? `no agent audio followed ${sample.anchor}`
          : sample.anchor === DELEGATED
            ? 'no session.commentary.appended came back for it, so that same audio is taken as the answer'
            : `${round(sample.toAudioMs)} ms to the first agent audio after ${sample.anchor} (the answer)`;
    const question =
      sample.toAudioMs === null
        ? ''
        : sample.fromQuestionMs === null
          ? '; no caller transcript came before it'
          : `; ${round(sample.fromQuestionMs)} ms from the caller's last transcript to the answer`;
    ctx.report.measured(
      item,
      `question ${i + 1}, target "${sample.target}": ${first}; ${anchored}${question}` +
        (sample.alreadySpeaking
          ? ' (the agent was speaking when it delegated, so this sample is left out of the median)'
          : ''),
    );
  });
  if (samples.length === 0) ctx.report.fail(item, 'the call produced no session.delegation.created event');
  const unexpected = samples.filter((sample) => sample.target !== mode).length;
  if (unexpected > 0)
    ctx.report.note(
      item,
      `${unexpected} delegation(s) named a target other than "${mode}"; the script answers only target "client"`,
    );
  const used = counted(samples);
  const toAudio = numbers(used.map((s) => s.toAudioMs));
  const toAudioMedian = median(toAudio);
  const fromQuestion = median(numbers(used.map((s) => s.fromQuestionMs)));
  if (toAudioMedian !== null)
    ctx.report.measured(
      item,
      `median over ${toAudio.length} sample(s): ${round(toAudioMedian)} ms from the delegation to the answer's first audio` +
        (fromQuestion === null ? '' : `, ${round(fromQuestion)} ms from the caller's last transcript`) +
        (used.length === samples.length
          ? ''
          : `; ${samples.length - used.length} sample(s) taken while the agent was speaking are left out`),
    );
  return samples;
}

export async function runDelegation(ctx: CheckContext, timing: DelegationTiming = DELEGATION_TIMING): Promise<void> {
  const { report } = ctx;
  const mode = choiceFlag(ctx.args, 'mode', [...MODES, 'both'] as const, 'both');
  if (mode === null) {
    report.fail(ROW, '--mode must be client, responses or both; no call was placed');
    return;
  }
  const questions = Math.round(numberFlag(ctx.args, 'questions', 5));
  // The design's choice of model for the Responses run unless the operator names another.
  const responsesModel = flag(ctx.args, 'responses-model') || 'gpt-6-luna';
  const samples: Record<Mode, DelegationSample[]> = { client: [], responses: [] };
  for (const one of MODES) {
    if (mode !== 'both' && mode !== one) continue;
    ctx.say(`${one} delegation: answer the phone and wait for the agent to speak.`);
    samples[one] = await runMode(ctx, one, questions, responsesModel, timing);
  }
  report.note(
    ROW,
    'the documented session.delegation.created event carries only an ID, a type and a target, not the question, so ' +
      'the script answers every delegation with the same fixed fact',
  );
  if (mode !== 'both') {
    report.note(ROW, `only ${mode} delegation was run, so there is nothing to compare: run with --mode=both`);
    return;
  }
  const client = counted(samples.client);
  const responses = counted(samples.responses);
  const byDelegation = decide(numbers(client.map((s) => s.toAudioMs)), numbers(responses.map((s) => s.toAudioMs)));
  if (byDelegation.choice === 'undecided') {
    report.note(ROW, byDelegation.detail);
    return;
  }
  report.measured(
    ROW,
    `from session.delegation.created to the answer's first audio (after session.commentary.appended under client delegation, after the first response.event under Responses delegation): ${byDelegation.detail}`,
  );
  const byQuestion = decide(
    numbers(client.map((s) => s.fromQuestionMs)),
    numbers(responses.map((s) => s.fromQuestionMs)),
  );
  if (byQuestion.choice === 'undecided') return;
  report.measured(ROW, `from the caller's last transcript to the answer's first audio: ${byQuestion.detail}`);
  if (byQuestion.choice !== byDelegation.choice)
    report.note(ROW, 'the two ways of timing disagree about the 300 ms rule: read the samples before choosing');
}

export const delegation: Check = {
  name: 'delegation',
  row: ROW,
  proves:
    'How long a delegated question takes to its first audio under client and under Responses delegation, and which one the 300 ms rule picks',
  operator: 'Answer each of the two calls and ask "What are your opening hours?" five times, waiting for each answer',
  needs: LIVE_CALL_NEEDS,
  places_call: true,
  run: (ctx) => runDelegation(ctx),
};
