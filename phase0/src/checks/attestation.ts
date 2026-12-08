// attestation: design section 19, row 8, "Outbound STIR/SHAKEN attestation and display through
// Twilio termination for numbers on Twilio and for verified caller IDs; the Canadian registration
// equivalent". The check places a short Calls API call from the Twilio number, and a second one from
// the verified caller ID when one is set, and reads the attestation Twilio reports: the StirStatus
// parameter of the status callbacks, and any STIR property of the call record. What the phone shows
// only the operator can see. With --call-sid=CA..., it places no call and reads an existing call
// instead, such as the trunk leg of the out-a check.

import type { Check, CheckContext } from '../context.ts';
import { flag } from '../context.ts';
import { str } from '../http.ts';
import type { Hook } from '../recorder.ts';
import {
  endCallQuietly,
  isRecord,
  optionalEnv,
  placeCall,
  pollCallEnd,
  problem,
  reporting,
  reportTwilioSignatures,
  STATUS_EVENTS,
  sayAndHangUp,
} from './twilio-common.ts';

export interface AttestationWaits {
  /** How many times the call is read while waiting for it to end, and how far apart. */
  pollTries: number;
  pollMs: number;
  /** For the last status callback to arrive after the call record says it ended. */
  graceMs: number;
}
const DEFAULT_WAITS: AttestationWaits = { pollTries: 30, pollMs: 2_500, graceMs: 3_000 };

const ROW = 'Outbound STIR/SHAKEN attestation';
const STATUS_PATH = '/hooks/twilio/attestation-status';

/** The call record's STIR properties, whatever they are called: the documentation did not name one. */
function stirProperties(json: unknown): string[] {
  if (!isRecord(json)) return [];
  return Object.entries(json)
    .filter(([name, value]) => /stir|verstat|attestation/i.test(name) && value !== null && value !== '')
    .map(([name, value]) => `${name}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

function reportRecord(ctx: CheckContext, who: string, json: unknown): void {
  const found = stirProperties(json);
  if (found.length > 0) ctx.report.measured(`${ROW}: the call record, ${who}`, found.join(', '));
  else
    ctx.report.note(
      `${ROW}: the call record, ${who}`,
      'the call record has no STIR property (looked for stir_verstat and the like)',
    );
}

export function makeAttestation(waits: Partial<AttestationWaits> = {}): Check {
  const w = { ...DEFAULT_WAITS, ...waits };

  async function oneCall(ctx: CheckContext, who: string, from: string): Promise<void> {
    const { report, env } = ctx;
    const recorder = await ctx.recorder();
    const item = `${ROW}: ${who}`;
    let callSid: string | undefined;
    // Placed once and never retried: a second request would be a second call. The hangup is registered
    // for Ctrl+C (which skips the `finally` below) before the request is sent. TimeLimit bounds the
    // call's length on Twilio's side (QUESTIONS.md Q14); the hangup in `finally` does not depend on it.
    const placed = placeCall(ctx, {
      To: env.P0_CALLEE_NUMBER,
      From: from,
      Twiml: sayAndHangUp('This is a phase zero test call. Goodbye.'),
      Timeout: 30,
      TimeLimit: 30,
      StatusCallback: `${env.P0_PUBLIC_URL}${STATUS_PATH}`,
      StatusCallbackEvent: STATUS_EVENTS,
      StatusCallbackMethod: 'POST',
    });
    const forget = placed.forget;
    try {
      const created = await placed.created;
      callSid = str(created.json, 'sid');
      if (!created.ok || callSid === undefined) {
        report.fail(item, `Twilio did not place the call: ${problem(ctx, created)}`);
        return;
      }
      ctx.say(`  Calling the callee from ${who}. Look at what the phone shows BEFORE answering, then answer.`);
      const end = await pollCallEnd(ctx, callSid, w.pollTries, w.pollMs);
      if (!end.ended)
        report.note(
          item,
          `the call had not ended after ${w.pollTries} reads (status ${end.status ?? 'unknown'}); it is hung up now`,
        );
      await ctx.sleep(w.graceMs);

      const sid = callSid;
      const callbacks = recorder
        .hooks()
        .filter((hook: Hook) => hook.path === STATUS_PATH && hook.params.CallSid === sid);
      const statuses = [
        ...new Set(callbacks.flatMap((hook) => (hook.params.StirStatus ? [hook.params.StirStatus] : []))),
      ];
      if (statuses.length > 0)
        report.measured(item, `StirStatus ${statuses.join(', ')} (from ${callbacks.length} status callback(s))`);
      else if (callbacks.length === 0)
        report.note(item, 'no status callback arrived for this call, so StirStatus could not be read');
      else
        report.note(
          item,
          `none of the ${callbacks.length} status callback(s) carried StirStatus (the call ended ${end.status ?? 'unknown'})`,
        );
      // The record is read again after the end, in case the property is filled in late.
      reportRecord(ctx, who, (await ctx.twilio.call(callSid)).json);
      report.manual(
        `Display: ${who}`,
        'what did the phone show: the number, a name, any "verified" mark or a spam warning? Note the carrier of the phone too',
      );
    } finally {
      await endCallQuietly(ctx, callSid);
      forget();
    }
  }

  async function run(ctx: CheckContext): Promise<void> {
    const { report, env } = ctx;
    report.note(
      ROW,
      "Twilio's documentation says SHAKEN/STIR is deployed only in the United States and France, so for a Canadian caller number an absent result is expected; the page names no Canadian registration equivalent",
    );
    const lookup = flag(ctx.args, 'call-sid');
    if (lookup !== undefined) {
      if (!/^CA[0-9a-f]{32}$/.test(lookup)) {
        report.fail(ROW, '--call-sid must be a call SID, which starts with CA');
        return;
      }
      // Out-A goes through trunk termination; its leg is read here and no new call is placed.
      const call = await ctx.twilio.call(lookup);
      if (!call.ok) report.fail(`${ROW}: the call given with --call-sid`, problem(ctx, call));
      else reportRecord(ctx, 'the call given with --call-sid', call.json);
      return;
    }
    report.note(
      `${ROW}: through Twilio termination`,
      'these calls go through the Calls API. For the trunk termination path, run out-a and then this check with --call-sid=<the SID of its trunk leg>',
    );
    const since = ctx.writer.elapsed();
    await oneCall(ctx, 'a number on Twilio (P0_TWILIO_NUMBER)', env.P0_TWILIO_NUMBER);
    const verified = optionalEnv(ctx, 'P0_VERIFIED_CALLER_ID');
    if (verified === undefined)
      report.note(`${ROW}: a verified caller ID`, 'not measured: P0_VERIFIED_CALLER_ID is not set');
    else await oneCall(ctx, 'a verified caller ID (P0_VERIFIED_CALLER_ID)', verified);
    reportTwilioSignatures(ctx, (await ctx.recorder()).hooks(), since);
  }

  return {
    name: 'attestation',
    row: 'Outbound STIR/SHAKEN attestation and display',
    proves:
      'Which attestation Twilio reports for a call from a Twilio number and from a verified caller ID, and (by eye) what the phone displays.',
    operator: 'Read what the callee phone shows before answering each call, then answer.',
    needs: [
      'P0_PUBLIC_URL',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_API_KEY_SID',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_AUTH_TOKEN',
      'P0_TWILIO_NUMBER',
      'P0_CALLEE_NUMBER',
    ],
    places_call: true,
    run: reporting(ROW, run),
  };
}

export const attestation: Check = makeAttestation();
