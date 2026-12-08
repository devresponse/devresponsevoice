// disaster-recovery: design section 19, row 6, the Twilio part: "trunk disaster recovery URL: called
// when every origination address fails, can <Dial> the backup number with the caller's ID and
// <Record> a voicemail". The check points the test trunk at an address that cannot answer, sets the
// trunk's disaster recovery URL to the recorder, and has the operator call the Twilio number. It
// then watches for Twilio's request, answers it with <Dial>, and after an unanswered dial with
// <Record>. The trunk is always put back as it was.

import type { Check, CheckContext } from '../context.ts';
import {
  ATTACH_HINT,
  attrs,
  awaitHook,
  callStart,
  endCallQuietly,
  guardTrunk,
  hookTime,
  numberOnTrunk,
  readTrunkState,
  reporting,
  reportTwilioSignatures,
  setDisasterRecovery,
  setOriginationUrls,
  twiml,
  UNREACHABLE_SIP,
  xmlAnswer,
} from './twilio-common.ts';

export interface DisasterRecoveryWaits {
  /** For the operator to place the call and Twilio to give up on the origination address. */
  callMs: number;
  /**
   * For the <Dial> to end: the backup phone rings for up to DIAL_RING_S and, if someone answers it
   * after all, the call lasts up to DIAL_TALK_S. The wait must outlast both, or an answered backup
   * phone would be reported as "no action request".
   */
  dialMs: number;
  /** For the voicemail to be left (the <Record> limit is 20 s). */
  voicemailMs: number;
}
export const DIAL_RING_S = 15;
export const DIAL_TALK_S = 60;
export const DISASTER_RECOVERY_WAITS: DisasterRecoveryWaits = {
  callMs: 180_000,
  dialMs: (DIAL_RING_S + DIAL_TALK_S + 15) * 1000,
  voicemailMs: 60_000,
};

const ITEM = 'Trunk disaster recovery URL: called when every origination address fails';
const DIAL = "Disaster recovery: can <Dial> the backup number with the caller's ID";
const RECORD = 'Disaster recovery: can <Record> a voicemail';

export function makeDisasterRecovery(waits: Partial<DisasterRecoveryWaits> = {}): Check {
  const w = { ...DISASTER_RECOVERY_WAITS, ...waits };

  async function run(ctx: CheckContext): Promise<void> {
    const { report, env } = ctx;
    const trunkSid = env.P0_TRUNK_SID;
    if (!(await numberOnTrunk(ctx, trunkSid, env.P0_TWILIO_NUMBER))) {
      report.fail(ITEM, ATTACH_HINT);
      return;
    }
    const recorder = await ctx.recorder();
    const origin = env.P0_PUBLIC_URL;
    const saved = await readTrunkState(ctx, trunkSid);

    const removeFirst = recorder.on('/twiml/disaster-recovery', (hook) => {
      // The caller's own number, as Twilio gave it, becomes the caller ID the backup phone sees.
      const dial = attrs({
        callerId: hook.params.From ?? '',
        timeout: DIAL_RING_S,
        timeLimit: DIAL_TALK_S,
        action: `${origin}/twiml/disaster-recovery-after`,
      });
      return xmlAnswer(twiml(`<Dial${dial}>${env.P0_SECOND_NUMBER}</Dial>`));
    });
    const removeAfter = recorder.on('/twiml/disaster-recovery-after', (hook) =>
      xmlAnswer(
        hook.params.DialCallStatus === 'completed'
          ? twiml('')
          : twiml(
              `<Say>Please leave a message.</Say><Record${attrs({ maxLength: 20, action: `${origin}/hooks/twilio/voicemail` })}/>`,
            ),
      ),
    );

    const since = ctx.writer.elapsed();
    let callSid: string | undefined;
    // Registered before the first change: Ctrl+C then restores the trunk and ends the operator's call.
    const restore = guardTrunk(ctx, saved);
    const forgetCall = ctx.onInterrupt(() => endCallQuietly(ctx, callSid));
    try {
      await setOriginationUrls(ctx, trunkSid, [
        { sipUrl: UNREACHABLE_SIP, priority: 1, weight: 1, enabled: true, friendlyName: 'phase0-unreachable' },
      ]);
      await setDisasterRecovery(ctx, trunkSid, `${origin}/twiml/disaster-recovery`, 'POST');
      ctx.say('  The trunk now points at an address that cannot answer.');
      ctx.say(
        '  Call the Twilio number from your mobile now. Do NOT answer the second phone; leave a short message when asked.',
      );

      const request = await awaitHook(
        recorder,
        (hook) => hook.path === '/twiml/disaster-recovery',
        w.callMs,
        'the disaster recovery request',
        since,
      );
      if (request === null) {
        report.fail(ITEM, `Twilio did not request the disaster recovery URL within ${Math.round(w.callMs / 1000)} s`);
        return;
      }
      callSid = request.params.CallSid;
      report.pass(ITEM, `Twilio requested the disaster recovery URL (${request.method})`);
      report.measured(
        'Disaster recovery request: the parameters Twilio sent (names only)',
        Object.keys(request.params).sort().join(', ') || 'none',
      );
      report.measured(
        'Disaster recovery request: From, To, CallStatus',
        ctx.redactor.text(
          `From ${request.params.From ?? '(absent)'}, To ${request.params.To ?? '(absent)'}, CallStatus ${request.params.CallStatus ?? '(absent)'}`,
        ),
      );
      if (callSid !== undefined) {
        const call = await ctx.twilio.call(callSid);
        const started = callStart(call.json);
        if (started === undefined) {
          report.note(
            'Disaster recovery: time from the call start to the request',
            'the call record gave no start time',
          );
        } else {
          // Twilio's record has whole seconds, so this is good to about a second.
          report.measured(
            'Disaster recovery: time from the call start to the request',
            `${((hookTime(ctx, request) - started) / 1000).toFixed(1)} s (the call record's start time has whole seconds)`,
          );
        }
      }

      const after = await awaitHook(
        recorder,
        (hook) => hook.path === '/twiml/disaster-recovery-after',
        w.dialMs,
        'the <Dial> action request',
        since,
      );
      if (after === null) {
        report.fail(DIAL, `Twilio did not request the <Dial> action within ${Math.round(w.dialMs / 1000)} s`);
        return;
      }
      report.measured(DIAL, `the dial ended with DialCallStatus ${after.params.DialCallStatus ?? '(absent)'}`);
      report.manual(DIAL, "did the second phone ring, and did it show your mobile's own number as the caller?");
      if (after.params.DialCallStatus === 'completed') {
        report.note(
          RECORD,
          'the second phone was answered, so no voicemail was asked for; run again without answering it',
        );
        return;
      }
      const voicemail = await awaitHook(
        recorder,
        (hook) => hook.path === '/hooks/twilio/voicemail',
        w.voicemailMs,
        'the <Record> callback',
        since,
      );
      if (voicemail === null)
        report.fail(RECORD, `no <Record> callback arrived within ${Math.round(w.voicemailMs / 1000)} s`);
      else if ((voicemail.params.RecordingUrl ?? '') === '')
        report.fail(RECORD, 'the <Record> callback carried no RecordingUrl');
      else
        report.pass(
          RECORD,
          `the <Record> callback carried a RecordingUrl (RecordingDuration ${voicemail.params.RecordingDuration ?? '(absent)'} s)`,
        );
    } finally {
      removeFirst();
      removeAfter();
      // The operator's call is ended so that it cannot outlive the run.
      await endCallQuietly(ctx, callSid);
      forgetCall();
      await restore();
      reportTwilioSignatures(ctx, recorder.hooks(), since);
    }
  }

  return {
    name: 'disaster-recovery',
    row: 'Twilio trunk disaster recovery URL',
    proves:
      "When no origination address answers, Twilio asks the disaster recovery URL, which can dial a backup number with the caller's ID and record a voicemail.",
    operator: 'Call the Twilio number from your mobile; do not answer the second phone; leave a message when asked.',
    needs: [
      'P0_PUBLIC_URL',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_API_KEY_SID',
      'TWILIO_API_KEY_SECRET',
      'TWILIO_AUTH_TOKEN',
      'P0_TRUNK_SID',
      'P0_TWILIO_NUMBER',
      'P0_SECOND_NUMBER',
    ],
    // The operator places it, but it is a real call, billed at Voice rates.
    places_call: true,
    run: reporting(ITEM, run),
  };
}

export const disasterRecovery: Check = makeDisasterRecovery();
