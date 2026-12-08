// Design 19, row 1: "GPT-Live outbound through Twilio termination: codec (PCMU/PCMA or Opus), caller
// ID, transport.failed codes, whether ringing is billed".
// How: one call placed by OpenAI through the test trunk, watched on the sideband. The times of
// transport.ringing and transport.answered, every transport.failed code and every usage figure are
// printed as they arrived; the trunk leg is then looked up on Twilio for its status, length, price and
// codec. `--scenario` picks which failure to provoke: answer (default), no-answer, decline, unassigned
// or bad-password. What the phone displayed is asked of the operator.

import type { Check, CheckContext } from '../context.ts';
import { field, num, str } from '../http.ts';
import type { LiveEvent } from '../openai-live.ts';
import { TWILIO_INSIGHTS } from '../twilio.ts';
import {
  CALL_TIMING,
  type CallTiming,
  choiceFlag,
  END_EVENTS,
  errorText,
  eventError,
  message,
  OUT_A_NEEDS,
  round,
  runTestCall,
  sinceCreate,
  type TestCall,
  testSession,
} from './live-common.ts';

const ROW =
  'GPT-Live outbound through Twilio termination: codec (PCMU/PCMA or Opus), caller ID, transport.failed codes, whether ringing is billed';
const PLACING = 'GPT-Live outbound through Twilio termination';
const CODEC = 'codec (PCMU/PCMA or Opus)';
const CALLER_ID = 'caller ID';
const FAILED = 'transport.failed codes';
const BILLED = 'whether ringing is billed';

const SCENARIOS = ['answer', 'no-answer', 'decline', 'unassigned', 'bad-password'] as const;
type Scenario = (typeof SCENARIOS)[number];

/** Not a credential of anything: it only has to differ from the trunk's real password. */
const WRONG_PASSWORD = 'Wrong-Password-For-Phase0-Test-000';

export interface OutATiming extends CallTiming {
  /** no-answer: how long the phone rings before the script hangs up. */
  ringMs: number;
  /** answer: how long the call stays up once answered. */
  talkMs: number;
  /** How long Twilio gets to list the trunk leg before each lookup, and how many lookups. */
  twilioSettleMs: number;
  twilioTries: number;
}
export const OUT_A_TIMING: OutATiming = {
  ...CALL_TIMING,
  ringMs: 20_000,
  talkMs: 15_000,
  twilioSettleMs: 5_000,
  twilioTries: 3,
};

const OPERATOR: Record<Scenario, string> = {
  answer: 'Answer the phone, say hello and stay on the line: the script hangs up. Note the number the phone displays.',
  'no-answer': 'Let the phone ring. Do not answer: the script hangs up after 20 s. Note the number it displays.',
  decline: 'Decline the call when the phone rings. Note the number it displays.',
  unassigned: 'Nothing: the script dials a fictional number that no subscriber holds.',
  'bad-password': 'Nothing: the script sends a wrong trunk password, so no phone should ring.',
};

function show(value: unknown): string {
  return value === undefined ? 'absent' : JSON.stringify(value);
}

/** Every key that contains "codec", anywhere in the JSON, as `path=value`. */
export function codecFields(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return [];
  const out: string[] = [];
  for (const [key, inner] of Object.entries(value)) {
    const here = path === '' ? key : `${path}.${key}`;
    if (/codec/i.test(key) && (inner === null || typeof inner !== 'object')) out.push(`${here}=${show(inner)}`);
    else out.push(...codecFields(inner, here));
  }
  return out;
}

function digits(text: string): string {
  return text.replace(/[^0-9]/g, '');
}

function reportProgress(ctx: CheckContext, call: TestCall, scenario: Scenario, timing: OutATiming): LiveEvent | null {
  const { report } = ctx;
  const side = call.sideband;
  const ringing = side.first('transport.ringing');
  if (ringing === undefined) report.note(PLACING, 'no transport.ringing event arrived on the sideband');
  else report.measured(PLACING, `transport.ringing ${sinceCreate(call, ringing)}`);

  const answered = side.first('transport.answered') ?? null;
  if (answered !== null) {
    report.measured(PLACING, `transport.answered ${sinceCreate(call, answered)}`);
    if (scenario !== 'answer')
      report.note(PLACING, `the call was answered, which scenario ${scenario} did not expect: run it again`);
  } else if (scenario === 'answer') {
    report.fail(
      PLACING,
      `no transport.answered arrived within ${round(timing.answerMs / 1000)} s of the create request`,
    );
  }

  const failures = side.all('transport.failed');
  for (const failure of failures)
    report.measured(
      FAILED,
      `scenario ${scenario}: ${ctx.redactor.text(eventError(failure))}, ${sinceCreate(call, failure)}`,
    );
  if (failures.length === 0)
    report.note(
      FAILED,
      scenario === 'answer'
        ? 'none on this call. Run the scenarios no-answer, decline, unassigned and bad-password to collect the codes'
        : `scenario ${scenario} produced no transport.failed event`,
    );
  if (call.capped) report.note(PLACING, `the script's ${round(timing.capMs / 1000)} s limit ended the call`);
  return answered;
}

function reportUsage(
  ctx: CheckContext,
  call: TestCall,
  closed: LiveEvent | null,
  answered: LiveEvent | null,
  scenario: Scenario,
): void {
  const { report } = ctx;
  const updates = call.sideband.all('session.usage.updated').map((event) => {
    const seconds = num(event.raw, 'usage', 'seconds');
    return `${seconds === undefined ? show(field(event.raw, 'usage')) : `${seconds} s`} at ${round(event.ms - call.createdMs)} ms`;
  });
  const shown =
    updates.length > 30 ? [...updates.slice(0, 29), `(${updates.length - 30} more)`, updates.at(-1)] : updates;
  report.measured(
    BILLED,
    updates.length === 0
      ? 'no session.usage.updated event arrived'
      : `session.usage.updated, by time since the create request: ${shown.join('; ')}`,
  );
  if (closed === null) {
    report.note(BILLED, 'no session.closed event arrived, so there is no final usage to compare');
    return;
  }
  const reason = str(closed.raw, 'reason') ?? 'not given';
  const final = num(closed.raw, 'usage', 'seconds');
  if (final === undefined) {
    report.note(
      BILLED,
      `session.closed (reason ${reason}) carried no usage.seconds: ${show(field(closed.raw, 'usage'))}`,
    );
    return;
  }
  const whole = (closed.ms - call.createdMs) / 1000;
  if (answered === null) {
    // Never answered: any usage at all was charged for setup or ringing.
    const verdict =
      final > 0
        ? 'above zero with no answer, so time before the answer is counted'
        : 'zero with no answer, so ringing was not counted';
    report.measured(
      BILLED,
      `scenario ${scenario}: final usage ${final} s (session.closed, reason ${reason}) after ${whole.toFixed(1)} s since the create request: ${verdict}`,
    );
    return;
  }
  const connected = (closed.ms - answered.ms) / 1000;
  const closest =
    Math.abs(final - connected) <= Math.abs(final - whole)
      ? 'closest to the connected time, so ringing looks unbilled'
      : 'closest to the time since creation, so ringing looks billed';
  report.measured(
    BILLED,
    `final usage ${final} s (session.closed, reason ${reason}); connected ${connected.toFixed(1)} s (closed minus answered); ` +
      `${whole.toFixed(1)} s since the create request: ${closest}. Times are arrival times at this script`,
  );
}

async function reportTwilioLeg(
  ctx: CheckContext,
  destination: string,
  startedAt: number,
  answered: boolean,
  timing: OutATiming,
): Promise<void> {
  const { report, twilio } = ctx;
  const clean = (text: string) => ctx.redactor.text(text);
  let leg: unknown;
  let seen = 'no lookup was made';
  for (let attempt = 0; attempt < timing.twilioTries && leg === undefined; attempt += 1) {
    // Twilio lists a call a little after it ends; these are reads, so asking again is safe.
    await ctx.sleep(timing.twilioSettleMs);
    try {
      const listed = await twilio.callsTo(destination, new Date(startedAt));
      const calls = field(listed.json, 'calls');
      if (!listed.ok || !Array.isArray(calls)) {
        seen = `the Calls list answered ${listed.status}: ${clean(errorText(listed))}`;
        continue;
      }
      seen = `the Calls list held ${calls.length} call(s) to the number, with directions ${show([...new Set(calls.map((c: unknown) => str(c, 'direction') ?? 'absent'))])}`;
      leg = calls.find((c: unknown) => {
        const started = Date.parse(str(c, 'start_time') ?? '');
        // Twilio's times have whole seconds, so allow the rounding.
        return (
          str(c, 'direction') === 'trunking-terminating' && (Number.isNaN(started) || started >= startedAt - 2_000)
        );
      });
    } catch (error) {
      seen = `the Calls list could not be read (${clean(message(error))})`;
    }
  }
  const settles = answered
    ? 'This call was answered with audio both ways, so the two agreed on a codec'
    : 'Only an answered call settles it (scenario answer)';
  report.note(
    CODEC,
    "Twilio's documentation says its trunks carry only G.711 (PCMU or PCMA), while OpenAI's reference for creating a " +
      `session asks an outbound trunk for Opus (its SIP guide does not). ${settles}`,
  );
  if (leg === undefined) {
    report.note(PLACING, `no trunk leg (direction "trunking-terminating") started after the check began: ${seen}`);
    return;
  }
  const sid = str(leg, 'sid');
  report.measured(
    PLACING,
    `Twilio's trunk leg ${sid ?? '(no sid)'}: status=${show(field(leg, 'status'))}, duration=${show(field(leg, 'duration'))}, ` +
      `price=${show(field(leg, 'price'))}, price_unit=${show(field(leg, 'price_unit'))}, start_time=${show(field(leg, 'start_time'))} ` +
      '(Twilio fills in the price some time after the call)',
  );
  if (sid === undefined) return;
  // The real SID reaches the terminal (result.json gets a stand-in): the next check takes it.
  ctx.say(`  For the attestation of this trunk leg, run: attestation --call-sid=${sid}`);
  const where = `Look the call up by its SID (${sid}) under Voice Insights in the Twilio Console`;
  try {
    const summary = await twilio.get(`${TWILIO_INSIGHTS}/Voice/${sid}/Summary`);
    if (!summary.ok) {
      report.note(
        CODEC,
        `the Insights summary is not ready (${summary.status}: ${clean(errorText(summary))}). ${where}`,
      );
      return;
    }
    const codecs = codecFields(summary.json);
    if (codecs.length > 0) report.measured(CODEC, `Twilio's Insights summary: ${clean(codecs.join(', '))}`);
    else
      report.note(
        CODEC,
        `the Insights summary names no codec yet (its keys: ${Object.keys((summary.json ?? {}) as object).join(', ') || 'none'}). ${where}`,
      );
  } catch (error) {
    report.note(CODEC, `the Insights summary could not be read (${clean(message(error))}). ${where}`);
  }
}

async function reportCallerId(ctx: CheckContext, scenario: Scenario): Promise<void> {
  const expected = ctx.env.P0_TWILIO_NUMBER;
  if (scenario === 'unassigned' || scenario === 'bad-password') return;
  const typed = (await ctx.ask('What number did the phone display? Type it, or press Enter to skip:')).trim();
  const shown = digits(typed);
  if (shown === '') {
    ctx.report.manual(CALLER_ID, 'compare what the phone displayed with P0_TWILIO_NUMBER and record it');
    return;
  }
  // What was typed is compared and then dropped. It never goes into a finding or a printed line: a
  // number typed in its national form is bare digits, which the redactor would not know for a number.
  // Phones often show the national form, so the last ten digits decide.
  const wanted = digits(expected);
  const same = wanted.endsWith(shown.slice(-10)) && shown.length >= 7;
  const form = typed.startsWith('+') || shown.length === wanted.length ? 'with its country code' : 'in a national form';
  if (same) ctx.report.pass(CALLER_ID, `the number the phone displayed is P0_TWILIO_NUMBER, ${form}`);
  else
    ctx.report.fail(
      CALLER_ID,
      `the number the phone displayed (${shown.length} digits typed) is not P0_TWILIO_NUMBER; neither number is repeated here`,
    );
}

export async function runOutA(ctx: CheckContext, timing: OutATiming = OUT_A_TIMING): Promise<void> {
  const { report } = ctx;
  const scenario = choiceFlag(ctx.args, 'scenario', SCENARIOS, 'answer');
  if (scenario === null) {
    report.fail(PLACING, `--scenario must be one of ${SCENARIOS.join(', ')}; no call was placed`);
    return;
  }
  let destination = ctx.env.P0_CALLEE_NUMBER;
  if (scenario === 'unassigned') {
    const caller = ctx.env.P0_TWILIO_NUMBER;
    if (!/^\+1[0-9]{10}$/.test(caller)) {
      report.fail(
        PLACING,
        'scenario unassigned needs a North American P0_TWILIO_NUMBER to build a fictional number from',
      );
      return;
    }
    // +1 NPA 555 01xx is reserved for fiction, so nobody's phone rings.
    destination = `${caller.slice(0, 5)}5550199`;
  }
  ctx.say(`Scenario ${scenario}. ${OPERATOR[scenario]}`);
  const startedAt = Date.now();
  const outcome = await runTestCall(
    ctx,
    {
      item: PLACING,
      session: testSession({}),
      destination,
      ...(scenario === 'bad-password' ? { trunk: { password: WRONG_PASSWORD }, refusalIsMeasurement: true } : {}),
    },
    timing,
    async (call) => {
      const side = call.sideband;
      if (scenario === 'no-answer') {
        // Start the 20 s from the ringing when it is reported, so the phone really rings that long.
        const first = await side.waitForType(['transport.ringing', ...END_EVENTS], timing.answerMs);
        if (first?.type === 'transport.ringing' || first === null) await side.waitForType(END_EVENTS, timing.ringMs);
        return;
      }
      const end = await side.waitForType(END_EVENTS, timing.answerMs);
      if (end?.type !== 'transport.answered') return;
      if (scenario === 'answer') await side.waitForType(['transport.failed', 'session.closed'], timing.talkMs);
    },
  );
  const { call } = outcome;
  if (call === null) {
    if (outcome.response !== null && scenario === 'bad-password')
      report.measured(
        FAILED,
        'scenario bad-password: the create request itself was refused (above), with no transport.failed event',
      );
    return;
  }
  const answered = reportProgress(ctx, call, scenario, timing);
  reportUsage(ctx, call, outcome.closed, answered, scenario);
  await reportTwilioLeg(ctx, destination, startedAt, answered !== null, timing);
  await reportCallerId(ctx, scenario);
}

export const outA: Check = {
  name: 'out-a',
  row: ROW,
  proves:
    'OpenAI can place a call through the Twilio trunk; prints the codec, the transport.failed code of each scenario and whether ringing counts as usage',
  operator:
    'Answer the test phone and say hello (or let it ring, or decline it, as --scenario says), then type the number it displayed',
  needs: OUT_A_NEEDS,
  places_call: true,
  run: (ctx) => runOutA(ctx),
};
