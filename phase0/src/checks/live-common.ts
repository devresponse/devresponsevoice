// What the Out-A checks share: placing one test call through the trunk, waiting for it to ring and be
// answered, and ending it. A call is placed with exactly one request (each request is a new call),
// every wait has a timeout, a timer caps the call's length, and the call is hung up in a finally block.

import { type CheckContext, flag } from '../context.ts';
import type { EnvName } from '../env.ts';
import { str, type VendorResponse } from '../http.ts';
import { LIVE_MODEL, type LiveEvent, type Sideband, type SipTrunk, speakFirst } from '../openai-live.ts';

/** What `runTestCall` reads: enough for a check that only talks to OpenAI. */
export const LIVE_CALL_NEEDS: readonly EnvName[] = [
  'OPENAI_API_KEY',
  'P0_TRUNK_DOMAIN',
  'P0_TRUNK_USERNAME',
  'P0_TRUNK_PASSWORD',
  'P0_TWILIO_NUMBER',
  'P0_CALLEE_NUMBER',
];
/** out-a also looks the trunk leg up on Twilio. */
export const OUT_A_NEEDS: readonly EnvName[] = [
  ...LIVE_CALL_NEEDS,
  'TWILIO_ACCOUNT_SID',
  'TWILIO_API_KEY_SID',
  'TWILIO_API_KEY_SECRET',
];

export const TEST_INSTRUCTIONS =
  'You are an automated test agent on a short phone test call. Speak English. Answer in one short sentence. ' +
  'Never ask for personal information. If the person says goodbye, say goodbye.';
export const TEST_OPENING = 'Hello, this is an automated test call. Please say hello.';

export const END_EVENTS: readonly string[] = ['transport.answered', 'transport.failed', 'session.closed'];
export const AUDIO_OUT = 'session.output_audio.delta';
export const TRANSCRIPT_IN = 'session.input_transcript.delta';

export interface CallTiming {
  /** How long the sideband may take to open. */
  attachMs: number;
  /** How long to wait for the call to be answered or to fail. */
  answerMs: number;
  /** The call's longest life: a timer hangs it up after this. */
  capMs: number;
  /** How long to wait for `session.closed` after asking the session to close. */
  closeMs: number;
}
export const CALL_TIMING: CallTiming = { attachMs: 10_000, answerMs: 60_000, capMs: 180_000, closeMs: 15_000 };

export interface TestCall {
  sessionId: string;
  destination: string;
  /** Milliseconds since the run began when the create request was sent, and when its answer came. */
  createdMs: number;
  acceptedMs: number;
  /** When the first sideband opened. Events that arrive with it may be the 3 s replay. */
  attachedMs: number;
  /** The attachment the call is closed through; a check that re-attaches replaces it. */
  sideband: Sideband;
  /** Other attachments to drop when the call ends. */
  others: Sideband[];
  /** Whether the cap timer hung the call up. */
  capped: boolean;
}

export interface CallOutcome {
  /** Null when no call was placed or its sideband never opened. */
  call: TestCall | null;
  /** The create request's answer, or null when none arrived. */
  response: VendorResponse | null;
  closed: LiveEvent | null;
}

export interface CallPlan {
  /** The words of the design row, for the findings about placing the call. */
  item: string;
  session: Record<string, unknown>;
  destination?: string;
  trunk?: Partial<SipTrunk>;
  channel?: string;
  /** A scenario that expects the create request to be refused reports it as a measurement. */
  refusalIsMeasurement?: boolean;
}

export function trunkFromEnv(ctx: CheckContext): SipTrunk {
  return {
    // Twilio's secure trunking takes TLS on port 5061.
    providerUrl: `sips:${ctx.env.P0_TRUNK_DOMAIN}:5061`,
    username: ctx.env.P0_TRUNK_USERNAME,
    password: ctx.env.P0_TRUNK_PASSWORD,
    callerNumber: ctx.env.P0_TWILIO_NUMBER,
  };
}

export function testSession(extra: {
  instructions?: string;
  opening?: string;
  store?: boolean;
  delegation?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    model: LIVE_MODEL,
    instructions: extra.instructions ?? TEST_INSTRUCTIONS,
    input: speakFirst(extra.opening ?? TEST_OPENING),
    audio: { output: { voice: 'marin' } },
    store: extra.store ?? false,
    ...(extra.delegation === undefined ? {} : { delegation: extra.delegation }),
  };
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The vendor's error as text: its code and message when the body has them, else the start of the body. */
export function errorText(response: VendorResponse): string {
  const code = str(response.json, 'error', 'code');
  const text = str(response.json, 'error', 'message') ?? str(response.json, 'message');
  if (text !== undefined) return code === undefined ? text : `${code}: ${text}`;
  return response.text === '' ? '(empty body)' : response.text.slice(0, 300);
}

/** The code and message of a `transport.failed` or `error` event, as found. */
export function eventError(event: LiveEvent): string {
  const code = str(event.raw, 'error', 'code') ?? '(no code)';
  const text = str(event.raw, 'error', 'message') ?? '(no message)';
  return `code ${code}, message "${text}"`;
}

export function round(ms: number): number {
  return Math.round(ms);
}

/** "1234 ms after the create request", with a warning when the event may be a replay. */
export function sinceCreate(call: TestCall, event: LiveEvent): string {
  const base = `${round(event.ms - call.createdMs)} ms after the create request`;
  // Events from before the attach arrive all at once with it, so their real time was earlier.
  return event.ms - call.attachedMs < 100
    ? `${base} or earlier (it arrived with the sideband's replay, ${round(call.attachedMs - call.createdMs)} ms in)`
    : base;
}

/**
 * Places one Out-A call, attaches the sideband at once, runs `body`, then ends the call. It reports a
 * finding for the create request, so a check ends with a finding even when the vendor refuses it.
 */
export async function runTestCall(
  ctx: CheckContext,
  plan: CallPlan,
  timing: CallTiming,
  body: (call: TestCall) => Promise<void>,
): Promise<CallOutcome> {
  const { report, live } = ctx;
  const clean = (text: string) => ctx.redactor.text(text);
  const destination = plan.destination ?? ctx.env.P0_CALLEE_NUMBER;
  const createdMs = ctx.writer.elapsed();
  // Registered BEFORE the request that places the call, and it waits for that request's answer: a run
  // stopped while the request is in flight still hangs up the call it places. (After an interrupt the
  // `finally` below never runs, because the process exits.)
  let placing: ReturnType<typeof live.placeSipCall> | undefined;
  const forget = ctx.onInterrupt(async () => {
    // When the run is already stopped, this runs at once, before the request below is made.
    await Promise.resolve();
    let id: string | null = null;
    try {
      id = (await placing)?.sessionId ?? null;
    } catch {
      // The request got no answer, so there is no session to hang up.
    }
    if (id !== null) await live.hangup(id);
  });
  let placed: Awaited<ReturnType<typeof live.placeSipCall>>;
  try {
    // One request only: a second one would be a second call.
    placing = live.placeSipCall(plan.session, destination, { ...trunkFromEnv(ctx), ...plan.trunk });
    placed = await placing;
  } catch (error) {
    forget();
    report.fail(
      plan.item,
      `the request that places the call got no answer (${clean(message(error))}). It was not sent again. If a phone ` +
        'rings anyway, the script cannot hang it up without a session ID: OpenAI ends ringing after 3 minutes',
    );
    return { call: null, response: null, closed: null };
  }
  const acceptedMs = ctx.writer.elapsed();
  const { response, sessionId } = placed;
  const took = `${round(acceptedMs - createdMs)} ms`;
  if (sessionId === null) {
    const detail = `POST /live/sessions answered ${response.status} after ${took} (201 expected): ${clean(errorText(response))}`;
    if (plan.refusalIsMeasurement === true) report.measured(plan.item, detail);
    else report.fail(plan.item, detail);
    forget();
    return { call: null, response, closed: null };
  }
  if (response.status === 201) report.pass(plan.item, `POST /live/sessions answered 201 after ${took}`);
  else report.measured(plan.item, `POST /live/sessions answered ${response.status} (201 expected) with a session ID`);

  let call: TestCall | null = null;
  let cap: ReturnType<typeof setTimeout> | undefined;
  let closed: LiveEvent | null = null;
  // From here a call exists; its hangup has been registered for an interrupt since before the request.
  try {
    // `attach` closes a socket that has not opened in time, so none is left attached to the call.
    const sideband = await live.attach(sessionId, plan.channel ?? 'main', timing.attachMs);
    const made: TestCall = {
      sessionId,
      destination,
      createdMs,
      acceptedMs,
      attachedMs: ctx.writer.elapsed(),
      sideband,
      others: [],
      capped: false,
    };
    call = made;
    cap = setTimeout(() => {
      made.capped = true;
      ctx.say(`  The call reached its ${round(timing.capMs / 1000)} s limit: hanging up.`);
      live.hangup(sessionId).catch(() => {});
    }, timing.capMs);
    await body(made);
  } catch (error) {
    report.fail(plan.item, `the check stopped early: ${clean(message(error))}`);
  } finally {
    if (cap !== undefined) clearTimeout(cap);
    if (call !== null) {
      try {
        closed = await call.sideband.closeSession(timing.closeMs);
      } catch {
        // The socket may already be gone; the hangup below still ends the call.
      }
    }
    try {
      // Always, even after session.close: a call that is still ringing or stuck must not stay up.
      await live.hangup(sessionId);
    } catch (error) {
      ctx.say(`  The hangup request failed (${clean(message(error))}). Check that the phone is not still on the call.`);
    }
    if (call !== null) {
      closed ??= await call.sideband.waitForType(['session.closed'], Math.min(timing.closeMs, 5_000));
      call.sideband.detach();
      for (const other of call.others) other.detach();
    }
    forget();
  }
  return { call, response, closed };
}

/** Waits for the call to be answered. Reports FAIL and returns null when it failed, closed or timed out. */
export async function requireAnswered(
  ctx: CheckContext,
  item: string,
  call: TestCall,
  timing: CallTiming,
): Promise<LiveEvent | null> {
  const end = await call.sideband.waitForType(END_EVENTS, timing.answerMs);
  if (end?.type === 'transport.answered') return end;
  if (end === null)
    ctx.report.fail(
      item,
      `the call was not answered within ${round(timing.answerMs / 1000)} s, so nothing was measured`,
    );
  else if (end.type === 'transport.failed')
    ctx.report.fail(item, `the call failed before it was answered: ${ctx.redactor.text(eventError(end))}`);
  else
    ctx.report.fail(
      item,
      `the session closed before the call was answered (reason ${str(end.raw, 'reason') ?? 'not given'})`,
    );
  return null;
}

/** A whole number from `--name=value`, or the fallback when absent or not a positive number. */
export function numberFlag(args: readonly string[], name: string, fallback: number): number {
  const raw = flag(args, name);
  const value = raw === undefined || raw === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** One of `choices` from `--name=value`, the fallback when absent, or null when it is something else. */
export function choiceFlag<T extends string>(
  args: readonly string[],
  name: string,
  choices: readonly T[],
  fallback: T,
): T | null {
  const raw = flag(args, name);
  if (raw === undefined) return fallback;
  return (choices as readonly string[]).includes(raw) ? (raw as T) : null;
}
