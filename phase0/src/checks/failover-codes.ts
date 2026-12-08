// failover-codes: design section 19, row 12, the Twilio part: "Which SIP answers make Twilio try the
// next origination address". Answering SIP with chosen codes needs a SIP endpoint, and these scripts
// have none (no SIP or audio on our machines), so the check first states what Twilio documents.
// It then runs the probes that need no SIP server of ours:
//   1. (default) origination 1 cannot answer, origination 2 is OpenAI: does OpenAI's webhook arrive?
//   2. (--reject-code=NNN) both originations are OpenAI, the second marked with a header; the script
//      rejects the first session with that code: does a second, marked webhook arrive?
// The trunk is always put back as it was.

import type { Check, CheckContext } from '../context.ts';
import { flag } from '../context.ts';
import { str } from '../http.ts';
import { openaiSipUri } from '../openai-live.ts';
import type { Hook } from '../recorder.ts';
import { sipUriWithHeaders } from '../twilio.ts';
import {
  ATTACH_HINT,
  awaitIncoming,
  callStart,
  guardTrunk,
  hookTime,
  listOf,
  numberOnTrunk,
  problem,
  readTrunkState,
  reporting,
  setOriginationUrls,
  sipHeaders,
  UNREACHABLE_SIP,
} from './twilio-common.ts';

export interface FailoverWaits {
  /** For the operator to place the call and Twilio to reach OpenAI. */
  callMs: number;
  /** For Twilio to try the second address after the first was rejected. */
  secondMs: number;
}
const DEFAULT_WAITS: FailoverWaits = { callMs: 180_000, secondMs: 20_000 };

const ROW = 'Which SIP answers make Twilio try the next origination address';
const MARKER = 'x-p0-attempt';

/** Refuses the session so that no conversation starts; 486 is "busy here". */
async function reject(ctx: CheckContext, hook: Hook, code: number): Promise<string> {
  const sessionId = str(hook.json, 'data', 'session_id');
  if (sessionId === undefined) return 'the webhook had no data.session_id, so the session could not be rejected';
  const res = await ctx.live.reject(sessionId, code);
  return res.ok ? `rejected with ${code}` : `rejecting with ${code} answered ${problem(ctx, res)}`;
}

export function makeFailoverCodes(waits: Partial<FailoverWaits> = {}): Check {
  const w = { ...DEFAULT_WAITS, ...waits };

  async function unreachableFirst(ctx: CheckContext, since: number, startedAt: Date): Promise<void> {
    const { report, env } = ctx;
    const item = `${ROW}: no response from the first address`;
    const recorder = await ctx.recorder();
    await setOriginationUrls(ctx, env.P0_TRUNK_SID, [
      { sipUrl: UNREACHABLE_SIP, priority: 1, weight: 1, enabled: true, friendlyName: 'phase0-unreachable' },
      {
        sipUrl: openaiSipUri(env.OPENAI_PROJECT_ID),
        priority: 2,
        weight: 1,
        enabled: true,
        friendlyName: 'phase0-openai',
      },
    ]);
    ctx.say('  The trunk now tries an address that cannot answer, then OpenAI.');
    ctx.say('  Call the Twilio number from your mobile now. The call is refused at once; that is expected.');
    // Only a webhook created during this run counts: a late delivery for an earlier call is turned away.
    const { hook: webhook } = await awaitIncoming(ctx, recorder, { item, timeoutMs: w.callMs, sinceMs: since });
    if (webhook === null) {
      report.fail(
        item,
        `OpenAI's incoming-call webhook did not arrive within ${Math.round(w.callMs / 1000)} s, so Twilio did not reach the second address`,
      );
      return;
    }
    const rejected = await reject(ctx, webhook, 486);
    report.pass(item, `OpenAI's webhook arrived, so Twilio moved on to the second address (${rejected})`);
    // The trunk's own record of the call gives the start; it has whole seconds.
    const calls = await ctx.twilio.callsTo(env.P0_TWILIO_NUMBER, startedAt);
    const starts = listOf(calls.json, 'calls')
      .map(callStart)
      .filter((ms): ms is number => ms !== undefined && ms >= startedAt.getTime() - 1_000);
    const arrived = hookTime(ctx, webhook);
    const start = starts.filter((ms) => ms <= arrived).sort((a, b) => b - a)[0];
    if (start === undefined)
      report.note(
        `${ROW}: time to fail over`,
        'no call record to the Twilio number was found for this run, so the time is not measured',
      );
    else
      report.measured(
        `${ROW}: time to fail over`,
        `${((arrived - start) / 1000).toFixed(1)} s from the call start to OpenAI's webhook (documented: 4 s without a response; the call record has whole seconds)`,
      );
  }

  async function rejectFirst(ctx: CheckContext, since: number, code: number): Promise<void> {
    const { report, env } = ctx;
    const item = `${ROW}: SIP ${code}`;
    const recorder = await ctx.recorder();
    const openai = openaiSipUri(env.OPENAI_PROJECT_ID);
    await setOriginationUrls(ctx, env.P0_TRUNK_SID, [
      { sipUrl: openai, priority: 1, weight: 1, enabled: true, friendlyName: 'phase0-openai-1' },
      {
        sipUrl: sipUriWithHeaders(openai, { 'X-P0-Attempt': '2' }),
        priority: 2,
        weight: 1,
        enabled: true,
        friendlyName: 'phase0-openai-2',
      },
    ]);
    ctx.say(`  Both origination addresses are OpenAI; the first session is rejected with SIP ${code}.`);
    ctx.say('  Call the Twilio number from your mobile now. The call is refused; that is expected.');
    const marked = (hook: Hook): boolean =>
      sipHeaders(hook).some((header) => header.name === MARKER && header.value === '2');
    const { hook: first } = await awaitIncoming(ctx, recorder, { item, timeoutMs: w.callMs, sinceMs: since });
    if (first === null) {
      report.fail(item, `OpenAI's incoming-call webhook did not arrive within ${Math.round(w.callMs / 1000)} s`);
      return;
    }
    if (marked(first)) {
      // Twilio went to the second address first, so the order was not what the priorities asked for.
      report.note(
        item,
        `the first webhook already carried the marker of the second address (${await reject(ctx, first, 486)}); not measured`,
      );
      return;
    }
    const rejected = await reject(ctx, first, code);
    // A repeat delivery of the first webhook names the same session, so it does not count.
    const firstSession = str(first.json, 'data', 'session_id');
    const { hook: second } = await awaitIncoming(ctx, recorder, {
      item,
      timeoutMs: w.secondMs,
      sinceMs: first.ms,
      ignore: (hook) => hook === first || str(hook.json, 'data', 'session_id') === firstSession,
    });
    if (second === null) {
      report.measured(
        item,
        `first session ${rejected}; no second webhook within ${Math.round(w.secondMs / 1000)} s: Twilio did NOT try the next address`,
      );
      return;
    }
    const again = await reject(ctx, second, 486);
    report.measured(
      item,
      `first session ${rejected}; a second webhook arrived ${Math.round(second.ms - first.ms)} ms later ${
        marked(second)
          ? 'carrying the marker of the second address: Twilio DID try the next address'
          : 'WITHOUT the marker of the second address'
      } (${again})`,
    );
  }

  async function run(ctx: CheckContext): Promise<void> {
    const { report, env } = ctx;
    report.note(`${ROW} (documented)`, 'no response from an address: Twilio fails over to the next after 4 s');
    report.note(
      `${ROW} (documented)`,
      'answers that do NOT fail over: 2xx, 400, 404, 405, 410, 416, 482, 484, 486 and 6xx; every other answer does',
    );
    report.note(
      `${ROW} (documented)`,
      'addresses are tried by priority (lowest first), then by weight; a trunk takes up to 10 origination URLs',
    );

    const codeArg = flag(ctx.args, 'reject-code');
    const code = codeArg === undefined ? undefined : Number(codeArg);
    if (code !== undefined && !(Number.isInteger(code) && code >= 300 && code <= 699)) {
      report.fail(ROW, '--reject-code must be a SIP status from 300 to 699');
      return;
    }
    if (!(await numberOnTrunk(ctx, env.P0_TRUNK_SID, env.P0_TWILIO_NUMBER))) {
      report.fail(ROW, ATTACH_HINT);
      return;
    }
    const saved = await readTrunkState(ctx, env.P0_TRUNK_SID);
    const since = ctx.writer.elapsed();
    const startedAt = new Date();
    // Registered before the first change: Ctrl+C then restores the trunk.
    const restore = guardTrunk(ctx, saved);
    try {
      if (code === undefined) await unreachableFirst(ctx, since, startedAt);
      else await rejectFirst(ctx, since, code);
    } finally {
      await restore();
    }
  }

  return {
    name: 'failover-codes',
    row: 'Which SIP answers make Twilio try the next origination address',
    proves:
      'Twilio moves on to the next origination address when the first does not answer; with --reject-code=NNN, whether that SIP answer makes it move on.',
    operator:
      'Call the Twilio number from your mobile when asked. Run once plain, then once per code with --reject-code=NNN.',
    needs: [
      'P0_PUBLIC_URL',
      'OPENAI_API_KEY',
      'OPENAI_PROJECT_ID',
      'OPENAI_WEBHOOK_SECRET',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_API_KEY_SID',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_AUTH_TOKEN',
      'P0_TRUNK_SID',
      'P0_TWILIO_NUMBER',
    ],
    // The operator places it, but it is a real call.
    places_call: true,
    run: reporting(ROW, run),
  };
}

export const failoverCodes: Check = makeFailoverCodes();
