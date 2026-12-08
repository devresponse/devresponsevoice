// out-b: design section 19, row 2, "Out-B: the X-DR-Task header arrives in OpenAI's webhook; AMD
// timing". Twilio's Calls API rings the callee; when they answer, TwiML dials OpenAI's SIP address
// with X-DR-Task on the URI. The check reads the header back from OpenAI's incoming-call webhook,
// accepts the session for a few seconds, and reads the answering machine detection result and the
// gaps between the recorded webhooks.

import { randomBytes } from 'node:crypto';
import type { Check, CheckContext } from '../context.ts';
import { flag } from '../context.ts';
import { str } from '../http.ts';
import { ATTACH_TIMEOUT_MS, LIVE_MODEL, openaiSipUri, type Sideband, speakFirst } from '../openai-live.ts';
import type { Hook } from '../recorder.ts';
import { escapeXml, type Params, sipUriWithHeaders } from '../twilio.ts';
import {
  attrs,
  awaitHook,
  awaitIncoming,
  createdDuringRun,
  endCallQuietly,
  problem,
  reporting,
  reportTwilioSignatures,
  STATUS_EVENTS,
  sipHeaders,
  twiml,
  xmlAnswer,
} from './twilio-common.ts';

export interface OutBWaits {
  /** From placing the call to OpenAI's webhook: ringing (30 s), the answer, then the SIP leg. */
  webhookMs: number;
  /** How long the sideband may take to open. */
  attachMs: number;
  /** How long the agent talks before both legs are hung up. */
  talkMs: number;
  /** How long to keep waiting for the AMD callback after the talk. */
  amdGraceMs: number;
}
const DEFAULT_WAITS: OutBWaits = {
  webhookMs: 75_000,
  attachMs: ATTACH_TIMEOUT_MS,
  talkMs: 12_000,
  amdGraceMs: 5_000,
};

const ITEM = "Out-B: the X-DR-Task header arrives in OpenAI's webhook";
const AMD = 'Out-B: AMD timing';

function gap(from: number | undefined, to: number | undefined): string {
  return from === undefined || to === undefined ? 'not measured' : `${Math.round(to - from)} ms`;
}

export function makeOutB(waits: Partial<OutBWaits> = {}): Check {
  const w = { ...DEFAULT_WAITS, ...waits };

  async function run(ctx: CheckContext): Promise<void> {
    const { report, env } = ctx;
    const mode = flag(ctx.args, 'amd') ?? 'async';
    const detect = flag(ctx.args, 'detect') ?? 'Enable';
    if (!['async', 'sync', 'off'].includes(mode) || !['Enable', 'DetectMessageEnd'].includes(detect)) {
      report.fail(AMD, 'use --amd=async|sync|off and --detect=Enable|DetectMessageEnd');
      return;
    }
    const recorder = await ctx.recorder();
    const origin = env.P0_PUBLIC_URL;
    const task = `task_phase0_${randomBytes(4).toString('hex')}`;
    const sipUri = sipUriWithHeaders(openaiSipUri(env.OPENAI_PROJECT_ID), { 'X-DR-Task': task });
    const dial = attrs({ timeLimit: 60, action: `${origin}/hooks/twilio/dial-action` });
    const sip = attrs({
      statusCallback: `${origin}/hooks/twilio/sip-status`,
      statusCallbackEvent: STATUS_EVENTS.join(' '),
    });
    const removeTwiml = recorder.on('/twiml/out-b', () =>
      xmlAnswer(twiml(`<Dial${dial}><Sip${sip}>${escapeXml(sipUri)}</Sip></Dial>`)),
    );

    const amdParams: Params =
      mode === 'off'
        ? {}
        : mode === 'sync'
          ? { MachineDetection: detect }
          : {
              MachineDetection: detect,
              AsyncAmd: true,
              AsyncAmdStatusCallback: `${origin}/hooks/twilio/amd`,
              AsyncAmdStatusCallbackMethod: 'POST',
            };
    const since = ctx.writer.elapsed();
    const taskOf = (hook: Hook): string | undefined =>
      sipHeaders(hook).find((header) => header.name === 'x-dr-task')?.value;
    let callSid: string | undefined;
    let sessionId: string | undefined;
    let sideband: Sideband | null = null;
    let matched: Hook | null = null;
    let creating: Promise<unknown> | undefined;
    /** Ends both legs; never throws. */
    const endBoth = async (): Promise<void> => {
      // The request that places the call may still be in flight (a run stopped right then): its
      // answer carries the SID, so it is waited for. A failed request placed no call this can end.
      await Promise.resolve();
      await creating?.catch(() => {});
      (sideband as Sideband | null)?.detach();
      if (sessionId !== undefined) {
        try {
          await ctx.live.hangup(sessionId);
        } catch (error) {
          ctx.say(
            `  Hanging up the OpenAI session failed: ${ctx.redactor.text(error instanceof Error ? error.message : String(error))}`,
          );
        }
      }
      await endCallQuietly(ctx, callSid);
    };
    // If the operator stops the run, the `finally` below never runs: the same cleanup is registered,
    // before the request that places the call is sent.
    const forget = ctx.onInterrupt(endBoth);
    try {
      // Placed once and never retried: a second request would be a second call. TimeLimit bounds the
      // call's length on Twilio's side (QUESTIONS.md Q14); the hangup below does not depend on it.
      const request = ctx.twilio
        .createCall({
          To: env.P0_CALLEE_NUMBER,
          From: env.P0_TWILIO_NUMBER,
          Url: `${origin}/twiml/out-b`,
          Timeout: 30,
          TimeLimit: 90,
          StatusCallback: `${origin}/hooks/twilio/call-status`,
          StatusCallbackEvent: STATUS_EVENTS,
          StatusCallbackMethod: 'POST',
          ...amdParams,
        })
        .then((res) => {
          // Set here, not after the check's own await, so the cleanup that waits for `creating` finds it.
          callSid = str(res.json, 'sid');
          return res;
        });
      creating = request;
      const created = await request;
      if (!created.ok || callSid === undefined) {
        report.fail(ITEM, `Twilio did not place the call: ${problem(ctx, created)}`);
        return;
      }
      ctx.say(`  Calling the callee now (AMD ${mode}). Answer the phone and say hello.`);

      // This run's webhook is the one created during the run that carries the value just sent. Any
      // other incoming-call webhook (a late delivery for an earlier call, say) is noted and rejected.
      const { hook: webhook, turnedAway } = await awaitIncoming(ctx, recorder, {
        item: ITEM,
        timeoutMs: w.webhookMs,
        sinceMs: since,
        accept: (hook) => taskOf(hook) === task,
      });
      matched = webhook;
      if (webhook === null) {
        const fresh = turnedAway.filter((hook) => createdDuringRun(ctx, hook));
        const last = fresh.at(-1);
        if (last === undefined) {
          report.fail(
            ITEM,
            `no live.transport.incoming webhook arrived within ${Math.round(w.webhookMs / 1000)} s of placing the call (was the phone answered, and does the OpenAI webhook endpoint point at {P0_PUBLIC_URL}/hooks/openai?)`,
          );
        } else {
          const bare = fresh.filter((hook) => taskOf(hook) === undefined).length;
          report.fail(
            ITEM,
            `${fresh.length} incoming-call webhook(s) from this run arrived, but none carried X-DR-Task with the value sent: ${bare} had no header named X-DR-Task, ${fresh.length - bare} had another value. Their sessions were rejected`,
          );
          report.measured(
            "SIP headers in OpenAI's webhook (names only)",
            sipHeaders(last)
              .map((header) => header.name)
              .join(', ') || 'none',
          );
        }
      } else {
        if (str(webhook.json, 'type') === 'live.call.incoming')
          report.note(ITEM, 'the webhook came under the deprecated name live.call.incoming');
        if (webhook.verified === true) report.pass("OpenAI's webhook signature", 'verified with OPENAI_WEBHOOK_SECRET');
        else if (webhook.verified === false)
          report.fail("OpenAI's webhook signature", 'did NOT verify with OPENAI_WEBHOOK_SECRET');
        else report.note("OpenAI's webhook signature", 'not checked: the recorder held no secret');

        const headers = sipHeaders(webhook);
        report.pass(ITEM, 'data.sip_headers holds X-DR-Task with the value sent');
        report.measured(
          "SIP headers in OpenAI's webhook (names only)",
          headers.length === 0 ? 'none' : headers.map((header) => header.name).join(', '),
        );

        sessionId = str(webhook.json, 'data', 'session_id');
        if (sessionId === undefined) {
          report.fail('Out-B: the session is accepted', 'the webhook has no data.session_id');
        } else {
          const accepted = await ctx.live.accept(sessionId, {
            model: LIVE_MODEL,
            instructions: 'You are a test agent on a short test call. Greet the caller, then make small talk briefly.',
            input: speakFirst('Hello, this is the phase zero test call.'),
          });
          const acceptedAt = ctx.writer.elapsed();
          if (accepted.ok) {
            report.pass('Out-B: the session is accepted', `accept answered ${accepted.status}`);
            report.measured('Out-B: webhook to accept completing', gap(webhook.ms, acceptedAt));
            try {
              // Bounded: a socket that neither opens nor fails must not hold both legs up.
              sideband = await ctx.live.attach(sessionId, 'main', w.attachMs);
            } catch (error) {
              report.note('Out-B: sideband', ctx.redactor.text(error instanceof Error ? error.message : String(error)));
            }
            await ctx.sleep(w.talkMs);
          } else {
            report.fail('Out-B: the session is accepted', problem(ctx, accepted));
          }
        }
      }
      if (mode === 'async')
        await awaitHook(recorder, (hook) => hook.path === '/hooks/twilio/amd', w.amdGraceMs, 'the AMD callback', since);
    } finally {
      // Both legs end here whatever happened above.
      await endBoth();
      forget();
      removeTwiml();
    }

    const hooks = recorder.hooks().filter((hook) => hook.ms >= since);
    const answered = hooks.find(
      (hook) => hook.path === '/hooks/twilio/call-status' && hook.params.CallStatus === 'in-progress',
    );
    const twimlRequest = hooks.find((hook) => hook.path === '/twiml/out-b');
    const webhook = matched as Hook | null;
    const amd = hooks.find((hook) => hook.path === '/hooks/twilio/amd');
    if (answered === undefined)
      report.note(
        AMD,
        'no call-status callback with CallStatus in-progress arrived, so gaps from the answer are not measured',
      );
    report.measured('Out-B: answered to the TwiML request', gap(answered?.ms, twimlRequest?.ms));
    report.measured("Out-B: answered to OpenAI's webhook", gap(answered?.ms, webhook?.ms));
    if (mode === 'async') {
      if (amd === undefined) {
        report.fail(AMD, `no AMD callback arrived within ${Math.round(w.amdGraceMs / 1000)} s after the talk`);
      } else {
        report.measured(
          AMD,
          `async ${detect}: AnsweredBy ${amd.params.AnsweredBy ?? '(absent)'}, MachineDetectionDuration ${
            amd.params.MachineDetectionDuration ?? '(absent)'
          } ms, answered to the AMD callback ${gap(answered?.ms, amd.ms)}`,
        );
      }
    } else if (mode === 'sync') {
      // With synchronous detection Twilio holds the TwiML request until it has decided.
      report.measured(
        AMD,
        `sync ${detect}: AnsweredBy ${twimlRequest?.params.AnsweredBy ?? '(absent from the TwiML request)'}, answered to the TwiML request ${gap(
          answered?.ms,
          twimlRequest?.ms,
        )}`,
      );
    } else {
      report.note(AMD, 'AMD was off for this run (--amd=off)');
    }
    reportTwilioSignatures(ctx, hooks);
  }

  return {
    name: 'out-b',
    row: "Out-B: the X-DR-Task header arrives in OpenAI's webhook; AMD timing",
    proves:
      "A header set on Twilio's <Sip> URI reaches OpenAI's incoming-call webhook, and how long answering machine detection takes.",
    operator: 'Answer the callee phone and say hello. Run again with --amd=sync, and once letting voicemail answer.',
    needs: [
      'P0_PUBLIC_URL',
      'OPENAI_API_KEY',
      'OPENAI_PROJECT_ID',
      'OPENAI_WEBHOOK_SECRET',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_API_KEY_SID',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_AUTH_TOKEN',
      'P0_TWILIO_NUMBER',
      'P0_CALLEE_NUMBER',
    ],
    places_call: true,
    run: reporting(ITEM, run),
  };
}

export const outB: Check = makeOutB();
