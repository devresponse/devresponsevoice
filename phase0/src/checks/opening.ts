// Design 19, row 4: 'A recorded opening on an outbound GPT-Live call within 1.5 s of "hello"'.
// How: an Out-A call whose session is told to speak a fixed opening first. Two times are taken from
// the sideband: transport.answered to the agent's first audio, and the callee's first transcript (the
// hello) to the agent's audio. Then the event the design assumes for playing a recorded clip is sent
// once, and whatever comes back in 3 s is printed: the documentation names no such event.

import type { Check, CheckContext } from '../context.ts';
import { num } from '../http.ts';
import type { LiveEvent } from '../openai-live.ts';
import {
  AUDIO_OUT,
  CALL_TIMING,
  type CallTiming,
  eventError,
  LIVE_CALL_NEEDS,
  requireAnswered,
  round,
  runTestCall,
  TRANSCRIPT_IN,
  testSession,
} from './live-common.ts';

const ROW = 'A recorded opening on an outbound GPT-Live call within 1.5 s of "hello"';
const OPENING =
  'Hello, this is the automated assistant for Phase Zero Testing. This call is recorded. Am I speaking with Alex?';
const FIXTURE_EVENT = 'session.output_audio.fixture.play';
export const OPENING_LIMIT_MS = 1_500;

export interface OpeningTiming extends CallTiming {
  /** How long to wait for the agent's first audio after the answer. */
  audioMs: number;
  /** How long to wait for the callee's hello after the answer. */
  helloMs: number;
  /** How long to watch for an answer to the fixture event. */
  probeMs: number;
}
export const OPENING_TIMING: OpeningTiming = { ...CALL_TIMING, audioMs: 10_000, helloMs: 10_000, probeMs: 3_000 };

export interface OpeningLatencies {
  /** transport.answered to the first agent audio after it. */
  answeredToAudioMs: number | null;
  /** The callee's first transcript after the answer to the first agent audio after that. */
  helloToAudioMs: number | null;
  /** The first agent audio after the answer, relative to the hello: negative when the agent began first. */
  openingAfterHelloMs: number | null;
  /** The hello transcript's own `start_ms` and `end_ms`, as the vendor sent them; null when absent. */
  helloStartMs: number | null;
  helloEndMs: number | null;
}

const NONE: OpeningLatencies = {
  answeredToAudioMs: null,
  helloToAudioMs: null,
  openingAfterHelloMs: null,
  helloStartMs: null,
  helloEndMs: null,
};

/** Events are compared by position, times by arrival. */
export function openingLatencies(events: readonly LiveEvent[]): OpeningLatencies {
  const answered = events.findIndex((e) => e.type === 'transport.answered');
  if (answered === -1) return NONE;
  const start = events[answered] as LiveEvent;
  const audio = events.find((e, i) => i > answered && e.type === AUDIO_OUT);
  const helloAt = events.findIndex((e, i) => i > answered && e.type === TRANSCRIPT_IN);
  const hello = helloAt === -1 ? undefined : events[helloAt];
  const afterHello = hello === undefined ? undefined : events.find((e, i) => i > helloAt && e.type === AUDIO_OUT);
  return {
    answeredToAudioMs: audio === undefined ? null : audio.ms - start.ms,
    helloToAudioMs: hello === undefined || afterHello === undefined ? null : afterHello.ms - hello.ms,
    openingAfterHelloMs: hello === undefined || audio === undefined ? null : audio.ms - hello.ms,
    helloStartMs: num(hello?.raw, 'start_ms') ?? null,
    helloEndMs: num(hello?.raw, 'end_ms') ?? null,
  };
}

function reportLatencies(ctx: CheckContext, found: OpeningLatencies, timing: OpeningTiming): void {
  const { report } = ctx;
  if (found.answeredToAudioMs === null) {
    report.fail(
      ROW,
      `the agent sent no audio within ${round(timing.audioMs / 1000)} s of the answer (the documentation does not promise that the model speaks first)`,
    );
    return;
  }
  const fromAnswer = `${round(found.answeredToAudioMs)} ms from transport.answered to the agent's first audio`;
  if (found.openingAfterHelloMs === null || found.helloToAudioMs === null) {
    const detail = `${fromAnswer}; no hello was transcribed, so the answer stands in for it (limit ${OPENING_LIMIT_MS} ms)`;
    if (found.answeredToAudioMs <= OPENING_LIMIT_MS) report.pass(ROW, detail);
    else report.fail(ROW, detail);
    return;
  }
  const fromHello =
    found.openingAfterHelloMs <= 0
      ? `the opening began ${round(-found.openingAfterHelloMs)} ms before the hello was transcribed (next audio ${round(found.helloToAudioMs)} ms after it)`
      : `${round(found.helloToAudioMs)} ms from the hello's first transcript to the agent's first audio`;
  // The hello is timed by when its first transcript reached this script, and a transcript arrives
  // after the words were spoken. So the real wait was longer than the figure, and a PASS near the limit
  // is not proof. The event's own start_ms and end_ms are printed for whoever reads the result.
  const stamps =
    found.helloStartMs === null && found.helloEndMs === null
      ? 'that transcript carried no start_ms or end_ms'
      : `that transcript's start_ms ${found.helloStartMs ?? 'absent'}, end_ms ${found.helloEndMs ?? 'absent'}`;
  const detail =
    `${fromAnswer}; ${fromHello} (limit ${OPENING_LIMIT_MS} ms after the hello). The hello is timed from the ` +
    `arrival of its first transcript, which lags the speech, so the callee waited longer than this; ${stamps}`;
  // An opening already playing when the hello lands has not kept the callee waiting.
  if (found.openingAfterHelloMs <= OPENING_LIMIT_MS) report.pass(ROW, detail);
  else report.fail(ROW, detail);
}

export async function runOpening(ctx: CheckContext, timing: OpeningTiming = OPENING_TIMING): Promise<void> {
  const { report } = ctx;
  ctx.say('Answer the phone and say "hello" at once, then listen to the opening.');
  let probe = '';
  let notSent = '';
  const outcome = await runTestCall(
    ctx,
    { item: ROW, session: testSession({ opening: OPENING }) },
    timing,
    async (call) => {
      const side = call.sideband;
      const answered = await requireAnswered(ctx, ROW, call, timing);
      if (answered === null) return;
      const [, hello] = await Promise.all([
        side.waitForType([AUDIO_OUT], timing.audioMs, answered.ms),
        side.waitForType([TRANSCRIPT_IN], timing.helloMs, answered.ms),
      ]);
      if (hello !== null) await side.waitForType([AUDIO_OUT], timing.audioMs, hello.ms);

      // A callee who hangs up after the opening ends the session. Nothing can be sent then, and "no
      // error came back" would read as if the vendor had accepted the event.
      const before = side.events.length;
      let sent: string;
      try {
        if (side.first('session.closed') !== undefined) throw new Error('the session had closed');
        sent = side.send({ type: FIXTURE_EVENT });
      } catch {
        notSent = `{"type":"${FIXTURE_EVENT}"} was not sent: the call had ended before the probe. Stay on the line and run it again`;
        return;
      }
      await side.waitFor((e) => e.type === 'error' && side.events.indexOf(e) >= before, timing.probeMs);
      const errors = side.events.slice(before).filter((e) => e.type === 'error');
      const others = [...new Set(side.events.slice(before).map((e) => e.type))].filter(
        (type) => type !== 'error' && /fixture/.test(type),
      );
      probe =
        errors.length > 0
          ? `sent {"type":"${FIXTURE_EVENT}"} (event_id ${sent}); the answer was an error event: ${errors.map((e) => ctx.redactor.text(eventError(e))).join('; ')}`
          : `sent {"type":"${FIXTURE_EVENT}"} (event_id ${sent}); no error event came back within ${round(timing.probeMs / 1000)} s` +
            (others.length > 0 ? `, but these events did: ${others.join(', ')}` : ' and no event that names a fixture');
    },
  );
  if (outcome.call === null) return;
  if (outcome.call.sideband.first('transport.answered') === undefined) return;
  reportLatencies(ctx, openingLatencies(outcome.call.sideband.events), timing);
  if (probe !== '') report.measured(ROW, probe);
  if (notSent !== '') report.note(ROW, notSent);
  report.note(
    ROW,
    `the opening timed here is spoken by the model from a developer message. OpenAI's documentation names no event for playing a recorded clip on a call, and ${FIXTURE_EVENT} is the design's assumption (10.2); the script sent it with no other field, because none is documented`,
  );
}

export const opening: Check = {
  name: 'opening',
  row: ROW,
  proves:
    "How soon after the answer and after the hello the agent starts its opening, and what OpenAI answers to the design's event for a recorded clip",
  operator: 'Answer the phone and say hello at once',
  needs: LIVE_CALL_NEEDS,
  places_call: true,
  run: (ctx) => runOpening(ctx),
};
