// The Twilio checks against a fake Twilio, a stand-in Live API and a real recorder on a free port.
// The test plays the vendors: it posts the webhooks they would send, signed so that they verify.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { makeAttestation } from '../src/checks/attestation.ts';
import {
  DIAL_RING_S,
  DIAL_TALK_S,
  DISASTER_RECOVERY_WAITS,
  makeDisasterRecovery,
} from '../src/checks/disaster-recovery.ts';
import { describeAnswer, makeDoctor } from '../src/checks/doctor.ts';
import { makeFailoverCodes } from '../src/checks/failover-codes.ts';
import { makeOutB } from '../src/checks/out-b.ts';
import { readTrunkState, restoreTrunk, trunkBeforeFile } from '../src/checks/twilio-common.ts';
import { twilioSetup, twilioTeardown } from '../src/checks/twilio-setup.ts';
import { makeTwilioSignature } from '../src/checks/twilio-signature.ts';
import type { Env } from '../src/env.ts';
import { TRAFFIC_FILE } from '../src/fixture.ts';
import type { Fetch } from '../src/http.ts';
import { twilioSignature } from '../src/signatures.ts';
import {
  FakeTwilio,
  type Harness,
  incomingWebhook,
  ORIGIN,
  startHarness,
  TEST_ENV,
  verdicts,
} from './support/twilio-fake.ts';

const TRUNK = TEST_ENV.P0_TRUNK_SID;
const OPENAI_SIP = `sip:${TEST_ENV.OPENAI_PROJECT_ID}@sip.api.openai.com;transport=tls`;

/** A fake Twilio that already has the test trunk, with the number attached and one origination URL. */
function withTrunk(): FakeTwilio {
  const twilio = new FakeTwilio();
  const trunk = twilio.addTrunk(TRUNK, { disaster_recovery_url: 'https://backup.example/twiml' });
  trunk.phoneNumbers.push({ sid: twilio.incomingNumbers[0]?.sid, phone_number: TEST_ENV.P0_TWILIO_NUMBER });
  trunk.originationUrls.push({
    sid: `OU${'3'.repeat(32)}`,
    sip_url: OPENAI_SIP,
    priority: 7,
    weight: 3,
    enabled: true,
    friendly_name: 'production',
  });
  return twilio;
}

function originationOf(twilio: FakeTwilio): unknown[] {
  return (twilio.trunks.get(TRUNK)?.originationUrls ?? []).map((row) => [row.sip_url, row.priority, row.weight]);
}

async function using(harness: Harness, body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } finally {
    await harness.close();
  }
}

/**
 * Ctrl+C at the moment the request that places a call has been sent and not yet answered. Resolves
 * with what the cleanups reported and the calls that were hung up by the time they had all run.
 */
function interruptWhilePlacing(h: Harness): Promise<{ problems: string[]; ended: string[] }> {
  return new Promise((resolve) => {
    let pressed = false;
    h.twilio.before('POST', /\/Calls\.json$/, () => {
      if (pressed) return;
      pressed = true;
      // Not waited for here: the cleanup itself waits for this request's answer.
      void h.interrupts.run(1_000).then((problems) => resolve({ problems, ended: [...h.twilio.ended] }));
    });
  });
}

/** A `sleep` that ends only when the test says so, so the check stands still at its first wait. */
function heldSleep(h: Harness): () => void {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.ctx.sleep = () => gate;
  return release;
}

function finding(harness: Harness, item: RegExp): string {
  const found = harness.report.findings.find((f) => item.test(f.item));
  return found === undefined ? '' : `${found.verdict} ${found.detail}`;
}

describe('out-b', () => {
  const HEADER_ITEM = "Out-B: the X-DR-Task header arrives in OpenAI's webhook";

  /** Plays Twilio and OpenAI after the call is placed; `header` names the header OpenAI passes on. */
  function playCall(h: Harness, header: string | null): void {
    h.twilio.after('POST', /\/Calls\.json$/, () => {
      void (async () => {
        const sid = [...h.twilio.calls.keys()][0] ?? '';
        await h.twilioHook('/hooks/twilio/call-status', { CallSid: sid, CallStatus: 'in-progress' });
        const twiml = await h.twilioHook('/twiml/out-b', { CallSid: sid, CallStatus: 'in-progress' });
        const task = /X-DR-Task=(task_phase0_[0-9a-f]{8})/.exec(twiml)?.[1] ?? 'missing';
        await h.twilioHook('/hooks/twilio/amd', {
          CallSid: sid,
          AnsweredBy: 'human',
          MachineDetectionDuration: '1840',
        });
        await h.openaiHook(incomingWebhook('live_fake1', header === null ? { 'Call-ID': 'abc' } : { [header]: task }));
      })();
    });
  }
  const check = makeOutB({ webhookMs: 500, talkMs: 5, amdGraceMs: 50 });

  it('passes when the webhook carries x-dr-task, measures AMD, and ends both legs', async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      playCall(h, 'x-dr-task');
      await check.run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(verdicts(h.report, 'PASS')).toContain(HEADER_ITEM);
      expect(finding(h, /^Out-B: AMD timing$/)).toContain('AnsweredBy human, MachineDetectionDuration 1840 ms');
      expect(finding(h, /names only/)).toBe('MEASURED x-dr-task');
      expect(finding(h, /^Twilio webhook signatures$/)).toBe('PASS 3 verified, 0 failed, 0 not checked, of 3');
      expect(finding(h, /webhook signature$/)).toContain('PASS');
      expect(h.live.actions).toEqual(['accept live_fake1', 'hangup live_fake1']);
      expect(h.live.attached()).toBe(1);
      expect(h.twilio.ended).toEqual([...h.twilio.calls.keys()]);

      const created = h.twilio.sent('POST', /\/Calls\.json$/);
      expect(created.length).toBe(1);
      expect(created[0]?.params).toMatchObject({
        Url: `${ORIGIN}/twiml/out-b`,
        TimeLimit: '90',
        Timeout: '30',
        MachineDetection: 'Enable',
        AsyncAmd: 'true',
        AsyncAmdStatusCallback: `${ORIGIN}/hooks/twilio/amd`,
      });
      expect(new URLSearchParams(created[0]?.body).getAll('StatusCallbackEvent').length).toBe(4);
    });
  });

  it('serves TwiML that dials the project with the header, XML-escaped', async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      let twiml = '';
      // Fetched while the request that places the call is held, so the check cannot have ended and
      // taken its TwiML away by the time the answer comes, however slow the machine is.
      h.twilio.before('POST', /\/Calls\.json$/, async () => {
        twiml = await h.twilioHook('/twiml/out-b', {});
      });
      await makeOutB({ webhookMs: 20, talkMs: 1, amdGraceMs: 1 }).run(h.ctx);
      expect(twiml).toContain(`<Dial timeLimit="60" action="${ORIGIN}/hooks/twilio/dial-action">`);
      expect(twiml).toContain('statusCallbackEvent="initiated ringing answered completed"');
      expect(twiml).toMatch(
        />sip:proj_phase0test@sip\.api\.openai\.com;transport=tls\?X-DR-Task=task_phase0_[0-9a-f]{8}<\/Sip>/,
      );
    });
  });

  it('fails when the webhook does not carry the header, refuses its session, and ends the call', async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      playCall(h, null);
      await check.run(h.ctx);
      expect(finding(h, /X-DR-Task/)).toContain('NOTE an incoming-call webhook that is not this run');
      const failed = h.report.findings.find((f) => f.verdict === 'FAIL' && f.item === HEADER_ITEM);
      expect(failed?.detail).toContain('1 incoming-call webhook(s) from this run arrived, but none carried X-DR-Task');
      expect(failed?.detail).toContain('1 had no header named X-DR-Task');
      expect(finding(h, /names only/)).toBe('MEASURED call-id');
      // A session that is not provably this run's is never answered.
      expect(h.live.actions).toEqual(['reject live_fake1 486']);
      expect(h.twilio.ended.length).toBe(1);
    });
  });

  it("turns away a late webhook from an earlier run and another call's webhook, then takes its own", async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      h.twilio.after('POST', /\/Calls\.json$/, () => {
        void (async () => {
          const twiml = await h.twilioHook('/twiml/out-b', {});
          const task = /X-DR-Task=(task_phase0_[0-9a-f]{8})/.exec(twiml)?.[1] ?? 'missing';
          // OpenAI retries a delivery for up to 72 hours: this one was created an hour ago.
          const hourAgo = Math.floor(Date.now() / 1000) - 3_600;
          await h.openaiHook(incomingWebhook('live_stale', { 'X-DR-Task': task }, hourAgo));
          await h.openaiHook(incomingWebhook('live_other', { 'X-DR-Task': 'task_phase0_00000000' }));
          await h.openaiHook(incomingWebhook('live_mine', { 'X-DR-Task': task }));
        })();
      });
      await check.run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual(['Out-B: AMD timing']);
      expect(verdicts(h.report, 'PASS')).toContain(HEADER_ITEM);
      const notes = h.report.findings.filter((f) => f.verdict === 'NOTE' && f.item === HEADER_ITEM);
      expect(notes.length).toBe(2);
      expect(notes[0]?.detail).toContain('from before the run began');
      expect(notes[0]?.detail).toContain('its session was rejected with 486');
      expect(notes[1]?.detail).toContain('does not match what this check sent');
      expect(h.live.actions).toEqual([
        'reject live_stale 486',
        'reject live_other 486',
        'accept live_mine',
        'hangup live_mine',
      ]);
    });
  });

  it('does not wait for ever on a sideband that never opens, and still ends both legs', async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      h.live.stallSidebands = true;
      playCall(h, 'X-DR-Task');
      await makeOutB({ webhookMs: 500, attachMs: 40, talkMs: 5, amdGraceMs: 50 }).run(h.ctx);
      expect(finding(h, /^Out-B: sideband$/)).toContain('NOTE Sideband main: the sideband did not open within 40 ms');
      expect(h.live.actions).toEqual(['accept live_fake1', 'hangup live_fake1']);
      expect(h.twilio.ended.length).toBe(1);
    });
  });

  it('hangs up the call that a request still in flight places, when the run is interrupted right then', async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      const interrupted = interruptWhilePlacing(h);
      const running = makeOutB({ webhookMs: 300, talkMs: 1, amdGraceMs: 1 }).run(h.ctx);
      // The check is still waiting for OpenAI's webhook: only the interrupt can have hung up.
      const { problems, ended } = await interrupted;
      expect(problems).toEqual([]);
      expect(h.twilio.calls.size).toBe(1);
      expect(ended).toEqual([...h.twilio.calls.keys()]);
      await running;
    });
  });

  it('ends both legs when the run is interrupted during the talk', async () => {
    const h = await startHarness({ name: 'out-b' });
    await using(h, async () => {
      playCall(h, 'x-dr-task');
      const running = makeOutB({ webhookMs: 500, talkMs: 300, amdGraceMs: 5 }).run(h.ctx);
      const until = Date.now() + 2_000;
      while (!h.live.actions.includes('accept live_fake1') && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(h.interrupts.pending).toBe(1);
      expect(await h.interrupts.run(1_000)).toEqual([]);
      // Before the check's own cleanup has had its turn, both legs are already down.
      expect(h.live.actions).toEqual(['accept live_fake1', 'hangup live_fake1']);
      expect(h.twilio.ended).toEqual([...h.twilio.calls.keys()]);
      await running;
      expect(h.interrupts.pending).toBe(0);
    });
  });

  it('fails and hangs up when no webhook arrives; reports the refusal when Twilio places no call', async () => {
    const h = await startHarness({ name: 'out-b', args: ['--amd=off'] });
    await using(h, async () => {
      await makeOutB({ webhookMs: 60, talkMs: 1, amdGraceMs: 1 }).run(h.ctx);
      expect(finding(h, /X-DR-Task/)).toContain('FAIL no live.transport.incoming webhook arrived');
      expect(h.twilio.ended.length).toBe(1);
      expect(h.twilio.sent('POST', /\/Calls\.json$/)[0]?.params.MachineDetection).toBeUndefined();
    });
    const twilio = new FakeTwilio();
    twilio.callRefusal = { status: 400, body: { code: 21219, message: 'The number is unverified' } };
    const refused = await startHarness({ name: 'out-b', twilio });
    await using(refused, async () => {
      await check.run(refused.ctx);
      expect(finding(refused, /X-DR-Task/)).toBe(
        'FAIL Twilio did not place the call: HTTP 400: The number is unverified',
      );
      expect(twilio.sent('POST', /./).length).toBe(1);
    });
  });
});

describe('disaster-recovery', () => {
  const waits = { callMs: 400, dialMs: 400, voicemailMs: 400 };

  it('answers the request with <Dial> and <Record>, and restores the trunk', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      let during: unknown[] = [];
      const twiml: string[] = [];
      twilio.after('POST', new RegExp(`/Trunks/${TRUNK}$`), (request) => {
        if (!request.params.DisasterRecoveryUrl?.startsWith(ORIGIN)) return;
        void (async () => {
          // While the check runs, the only origination URL is the one that cannot answer.
          during = originationOf(twilio);
          const call = { CallSid: `CA${'4'.repeat(32)}`, From: '+14155550107', To: TEST_ENV.P0_TWILIO_NUMBER };
          twiml.push(await h.twilioHook('/twiml/disaster-recovery', { ...call, CallStatus: 'ringing' }));
          twiml.push(await h.twilioHook('/twiml/disaster-recovery-after', { ...call, DialCallStatus: 'no-answer' }));
          await h.twilioHook('/hooks/twilio/voicemail', {
            ...call,
            RecordingUrl: 'https://api.twilio.com/recording',
            RecordingDuration: '4',
          });
        })();
      });
      await makeDisasterRecovery(waits).run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(verdicts(h.report, 'PASS')).toEqual([
        'Trunk disaster recovery URL: called when every origination address fails',
        'Disaster recovery: can <Record> a voicemail',
        'Trunk restored',
        'Twilio webhook signatures',
      ]);
      expect(verdicts(h.report, 'MANUAL').length).toBe(1);
      expect(during).toEqual([['sip:phase0-unreachable.invalid;transport=tls', 1, 1]]);
      expect(twiml[0]).toContain(
        `<Dial callerId="+14155550107" timeout="15" timeLimit="60" action="${ORIGIN}/twiml/disaster-recovery-after">${TEST_ENV.P0_SECOND_NUMBER}</Dial>`,
      );
      expect(twiml[1]).toContain(
        `<Say>Please leave a message.</Say><Record maxLength="20" action="${ORIGIN}/hooks/twilio/voicemail"/>`,
      );
      expect(originationOf(twilio)).toEqual(before);
      expect(twilio.trunks.get(TRUNK)?.record.disaster_recovery_url).toBe('https://backup.example/twiml');
    });
  });

  it('saves the trunk to the run folder with real values, and an interrupt puts the trunk back', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      const running = makeDisasterRecovery({ ...waits, callMs: 400 }).run(h.ctx);
      const until = Date.now() + 2_000;
      while (!String(twilio.trunks.get(TRUNK)?.record.disaster_recovery_url).startsWith(ORIGIN) && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 2));
      // The trunk is changed and the check is waiting for the operator's call: Ctrl+C now.
      expect(originationOf(twilio)).not.toEqual(before);
      const saved = JSON.parse(readFileSync(trunkBeforeFile(h.ctx), 'utf8'));
      expect(saved).toEqual({
        trunkSid: TRUNK,
        origination: [{ sipUrl: OPENAI_SIP, priority: 7, weight: 3, enabled: true, friendlyName: 'production' }],
        disasterRecoveryUrl: 'https://backup.example/twiml',
        disasterRecoveryMethod: 'POST',
      });
      expect(h.interrupts.pending).toBe(2);
      expect(await h.interrupts.run(2_000)).toEqual([]);
      expect(originationOf(twilio)).toEqual(before);
      expect(twilio.trunks.get(TRUNK)?.record.disaster_recovery_url).toBe('https://backup.example/twiml');
      expect(verdicts(h.report, 'PASS')).toContain('Trunk restored');
      await running;
      expect(originationOf(twilio)).toEqual(before);
    });
  });

  it('keeps the saved trunk out of the run folder, which is what gets copied once it has been read', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      await makeDisasterRecovery({ ...waits, callMs: 20 }).run(h.ctx);
      const file = trunkBeforeFile(h.ctx);
      expect(dirname(file)).toBe(dirname(h.dir));
      expect(basename(file)).toBe(`${basename(h.dir)}.trunk-before.json`);
      expect(readFileSync(file, 'utf8')).toContain(TEST_ENV.OPENAI_PROJECT_ID);
      // Nothing in the run folder holds the real project ID.
      for (const name of readdirSync(h.dir))
        expect(readFileSync(join(h.dir, name), 'utf8')).not.toContain(TEST_ENV.OPENAI_PROJECT_ID);
    });
  });

  it('restores the trunk once when the run is interrupted while the check is restoring it', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      let removals = 0;
      let interrupted: Promise<string[]> | null = null;
      // The first removal is the check changing the trunk; the second is its own restore at work.
      twilio.before('DELETE', /\/OriginationUrls\/OU/, () => {
        removals += 1;
        if (removals === 2) interrupted = h.interrupts.run(2_000);
      });
      await makeDisasterRecovery({ ...waits, callMs: 20 }).run(h.ctx);
      expect(interrupted).not.toBeNull();
      expect(await interrupted).toEqual([]);
      const restored = h.report.findings.filter((f) => f.item === 'Trunk restored');
      expect(restored.map((f) => f.verdict)).toEqual(['PASS']);
      expect(originationOf(twilio)).toEqual(before);
      // One restore: the saved address was added once, not twice.
      expect(twilio.sent('POST', /\/OriginationUrls$/).filter((r) => r.params.SipUrl === OPENAI_SIP).length).toBe(1);
      expect(h.interrupts.pending).toBe(0);
    });
  });

  it('stops changing the trunk once an interrupt has begun, and puts it back', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      let interrupted: Promise<string[]> | null = null;
      // Ctrl+C while the check's first change, the removal of the saved address, is in flight.
      twilio.before('DELETE', /\/OriginationUrls\/OU/, () => {
        interrupted ??= h.interrupts.run(2_000);
      });
      await makeDisasterRecovery({ ...waits, callMs: 20 }).run(h.ctx);
      expect(await interrupted).toEqual([]);
      // The check's next change, adding the address that cannot answer, was never sent.
      expect(twilio.sent('POST', /\/OriginationUrls$/).map((r) => r.params.SipUrl)).toEqual([OPENAI_SIP]);
      expect(twilio.sent('POST', new RegExp(`/Trunks/${TRUNK}$`)).map((r) => r.params.DisasterRecoveryUrl)).toEqual([
        'https://backup.example/twiml',
      ]);
      expect(h.report.findings.filter((f) => f.item === 'Trunk restored').map((f) => f.verdict)).toEqual(['PASS']);
      expect(originationOf(twilio)).toEqual(before);
      expect(twilio.trunks.get(TRUNK)?.record.disaster_recovery_url).toBe('https://backup.example/twiml');
    });
  });

  it('runs the restore once more when the trunk read back is not the saved one', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      const saved = await readTrunkState(h.ctx, TRUNK);
      let strays = 0;
      // A request of the check's that was still under way lands in the middle of the restore.
      twilio.before('POST', /\/OriginationUrls$/, () => {
        if (strays > 0) return;
        strays += 1;
        twilio.trunks.get(TRUNK)?.originationUrls.push({
          sid: `OU${'9'.repeat(32)}`,
          sip_url: 'sip:phase0-unreachable.invalid;transport=tls',
          priority: 1,
          weight: 1,
          enabled: true,
        });
      });
      await restoreTrunk(h.ctx, saved);
      expect(h.report.findings.map((f) => `${f.verdict} ${f.item}`)).toEqual(['PASS Trunk restored']);
      expect(originationOf(twilio)).toEqual(before);
      expect(twilio.sent('POST', /\/OriginationUrls$/).length).toBe(2);
    });
  });

  it('does not report the trunk restored when Twilio keeps the disaster recovery URL', async () => {
    const twilio = withTrunk();
    // This trunk had no disaster recovery URL, so the restore has to clear the one the check set.
    (twilio.trunks.get(TRUNK)?.record ?? {}).disaster_recovery_url = null;
    twilio.keepsDisasterRecoveryUrl = true;
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      await makeDisasterRecovery({ ...waits, callMs: 30 }).run(h.ctx);
      expect(finding(h, /^Trunk restored$/)).toContain('FAIL could not put back');
      expect(finding(h, /^Trunk restored$/)).toContain('the trunk still has a disaster recovery URL');
      // What the operator needs to repair it by hand is printed, real values and all.
      expect(h.lines.join('\n')).toContain(`${OPENAI_SIP} (priority 7, weight 3)`);
      expect(h.lines.join('\n')).toContain(trunkBeforeFile(h.ctx));
    });
  });

  it('does not report the trunk restored when the origination URLs read back are not the saved ones', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      // Twilio answers 201 to every origination URL from now on, and lists none of them.
      twilio.after('POST', new RegExp(`/Trunks/${TRUNK}$`), () => {
        twilio.dropsOriginationUrls = true;
      });
      await makeDisasterRecovery({ ...waits, callMs: 60 }).run(h.ctx);
      expect(finding(h, /^Trunk restored$/)).toContain('FAIL could not put back');
      expect(finding(h, /^Trunk restored$/)).toContain('0 origination URL(s) that are not the 1 saved');
    });
  });

  it('takes the number for attached by its SID, as twilio-setup attaches it', async () => {
    const twilio = withTrunk();
    // The trunk's list names the number by SID only.
    const trunk = twilio.trunks.get(TRUNK);
    trunk?.phoneNumbers.splice(0, 1, { sid: twilio.incomingNumbers[0]?.sid });
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      await makeDisasterRecovery({ ...waits, callMs: 20 }).run(h.ctx);
      expect(h.report.findings.map((f) => f.detail).join('\n')).not.toContain('twilio-setup --attach-number');
      expect(existsSync(trunkBeforeFile(h.ctx))).toBe(true);
    });
  });

  it('waits for the <Dial> longer than the backup phone can ring and talk', () => {
    // Otherwise an answered backup phone is reported as "no action request" instead of the note.
    expect(DISASTER_RECOVERY_WAITS.dialMs).toBeGreaterThan((DIAL_RING_S + DIAL_TALK_S) * 1000);
  });

  it('restores the origination URLs even when the wait times out', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      await makeDisasterRecovery({ ...waits, callMs: 40 }).run(h.ctx);
      expect(finding(h, /called when every origination address fails/)).toContain('FAIL Twilio did not request');
      expect(verdicts(h.report, 'PASS')).toContain('Trunk restored');
      expect(originationOf(twilio)).toEqual(before);
      expect(twilio.trunks.get(TRUNK)?.record.disaster_recovery_url).toBe('https://backup.example/twiml');
    });
  });

  it('changes nothing when the number is not attached to the trunk', async () => {
    const twilio = new FakeTwilio();
    twilio.addTrunk(TRUNK);
    const h = await startHarness({ name: 'disaster-recovery', twilio });
    await using(h, async () => {
      await makeDisasterRecovery(waits).run(h.ctx);
      expect(finding(h, /disaster recovery/)).toContain('twilio-setup --attach-number');
      expect(twilio.requests.every((request) => request.method === 'GET')).toBe(true);
    });
  });
});

describe('twilio-setup and twilio-teardown', () => {
  const changes = (twilio: FakeTwilio): number => twilio.requests.filter((request) => request.method !== 'GET').length;

  it('creates the trunk and the credential once; a second run creates nothing', async () => {
    const twilio = new FakeTwilio();
    const first = await startHarness({ name: 'twilio-setup', twilio });
    await using(first, async () => {
      await twilioSetup.run(first.ctx);
      expect(verdicts(first.report, 'FAIL')).toEqual([]);
      const trunk = [...twilio.trunks.values()][0];
      expect(trunk?.record).toMatchObject({ friendly_name: 'phase0-test', secure: true });
      expect(String(trunk?.record.domain_name)).toMatch(/^phase0-[0-9a-f]{8}\.pstn\.twilio\.com$/);
      expect(twilio.credentials.map((row) => row.username)).toEqual([TEST_ENV.P0_TRUNK_USERNAME]);
      expect(trunk?.credentialLists.length).toBe(1);
      // Without --attach-number the number stays where it is, and the output says why.
      expect(trunk?.phoneNumbers).toEqual([]);
      expect(finding(first, /^Twilio number on the trunk$/)).toContain(
        'NOTE not attached. Attaching changes where incoming calls',
      );
      expect(first.lines).toContain(`P0_TRUNK_SID=${String(trunk?.record.sid)}`);
      expect(first.lines).toContain(`P0_TRUNK_DOMAIN=${String(trunk?.record.domain_name)}`);
      // The password went to Twilio and nowhere else.
      expect(first.lines.join('\n')).not.toContain(TEST_ENV.P0_TRUNK_PASSWORD);
      expect(readFileSync(join(first.dir, TRAFFIC_FILE), 'utf8')).not.toContain(TEST_ENV.P0_TRUNK_PASSWORD);
    });
    const made = changes(twilio);
    expect(made).toBe(4);
    const second = await startHarness({ name: 'twilio-setup', twilio });
    await using(second, async () => {
      await twilioSetup.run(second.ctx);
      expect(verdicts(second.report, 'FAIL')).toEqual([]);
      expect(changes(twilio)).toBe(made);
      expect(twilio.trunks.size).toBe(1);
      expect(finding(second, /^Credential list$/)).toContain(
        'NOTE "phase0-test" exists already and holds P0_TRUNK_USERNAME',
      );
    });
  });

  it('attaches the number only with --attach-number, and teardown removes everything', async () => {
    const twilio = new FakeTwilio();
    const setup = await startHarness({ name: 'twilio-setup', twilio, args: ['--attach-number'] });
    await using(setup, async () => {
      await twilioSetup.run(setup.ctx);
      const trunk = [...twilio.trunks.values()][0];
      expect(trunk?.phoneNumbers.map((row) => row.phone_number)).toEqual([TEST_ENV.P0_TWILIO_NUMBER]);
      trunk?.originationUrls.push({ sid: `OU${'5'.repeat(32)}`, sip_url: OPENAI_SIP });
    });
    const teardown = await startHarness({ name: 'twilio-teardown', twilio });
    await using(teardown, async () => {
      await twilioTeardown.run(teardown.ctx);
      expect(verdicts(teardown.report, 'FAIL')).toEqual([]);
      expect(verdicts(teardown.report, 'PASS')).toEqual([
        'Origination URLs',
        'Credential list on the trunk',
        'Twilio number on the trunk',
        'Test trunk',
        'Credential list',
      ]);
      expect(twilio.trunks.size).toBe(0);
      expect(twilio.credentialLists).toEqual([]);
      expect(twilio.sent('DELETE', /./).length).toBe(5);
    });
    const again = await startHarness({ name: 'twilio-teardown', twilio });
    await using(again, async () => {
      await twilioTeardown.run(again.ctx);
      expect(verdicts(again.report, 'FAIL')).toEqual([]);
      expect(twilio.sent('DELETE', /./).length).toBe(5);
    });
  });
});

describe('twilio-setup with a credential list left half made', () => {
  it('fails when the list it would reuse holds no credential for P0_TRUNK_USERNAME', async () => {
    const twilio = new FakeTwilio();
    // What a first run leaves when the list was created and its credential refused.
    const sid = `CL${'8'.repeat(32)}`;
    twilio.credentialLists.push({ sid, friendly_name: 'phase0-test' });
    const h = await startHarness({ name: 'twilio-setup', twilio });
    await using(h, async () => {
      await twilioSetup.run(h.ctx);
      expect(twilio.sent('GET', /\/Credentials\.json$/).length).toBe(1);
      expect(finding(h, /^Credential list$/)).toContain('FAIL "phase0-test" exists already but holds no credential');
      expect(finding(h, /^Credential list$/)).toContain('Run twilio-teardown and then twilio-setup');
    });
    // Another user's credential in the list does not count.
    twilio.credentials.push({ sid: `CR${'8'.repeat(32)}`, credential_list_sid: sid, username: 'someone-else' });
    const again = await startHarness({ name: 'twilio-setup', twilio });
    await using(again, async () => {
      await twilioSetup.run(again.ctx);
      expect(finding(again, /^Credential list$/)).toContain('FAIL');
    });
  });

  it('says in twilio-teardown that the webhook signing objects are not removed, and how to remove them', async () => {
    const h = await startHarness({ name: 'twilio-teardown' });
    await using(h, async () => {
      await twilioTeardown.run(h.ctx);
      expect(finding(h, /^Webhook signing objects$/)).toContain('twilio-signature --remove=');
    });
  });
});

describe('attestation', () => {
  const waits = { pollTries: 2, pollMs: 1, graceMs: 30 };
  const STATUS = '/hooks/twilio/attestation-status';

  it('hangs the call up when the run is interrupted', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({ name: 'attestation', twilio, env: { ...TEST_ENV } });
    await using(h, async () => {
      // The check stands still at its first wait (the grace period after the first call has ended),
      // and Ctrl+C comes while it reads the first call, which it has placed and knows the SID of.
      const release = heldSleep(h);
      const interrupted = new Promise<string[]>((resolve) => {
        let pressed = false;
        twilio.before('GET', /\/Calls\/CA[0-9a-f]{32}\.json$/, () => {
          if (pressed) return;
          pressed = true;
          void h.interrupts.run(1_000).then(resolve);
        });
      });
      const running = makeAttestation({ pollTries: 1, pollMs: 1, graceMs: 1 }).run(h.ctx);
      expect(await interrupted).toEqual([]);
      // The check has not moved, so it was the interrupt that hung the first call up.
      expect(twilio.ended).toEqual([...twilio.calls.keys()]);
      expect(twilio.calls.size).toBe(1);
      release();
      await running;
      // Each call is ended by the check as well. The second is placed after the run was stopped, so
      // its cleanup runs the moment it is registered: that call is hung up as soon as it exists.
      const [first, second] = [...twilio.calls.keys()];
      expect(twilio.ended.filter((sid) => sid === first).length).toBe(2);
      expect(twilio.ended.filter((sid) => sid === second).length).toBe(2);
      expect(h.interrupts.pending).toBe(0);
    });
  });

  it('hangs up the call that a request still in flight places, when the run is interrupted right then', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({ name: 'attestation', twilio, env: { ...TEST_ENV } });
    await using(h, async () => {
      const release = heldSleep(h);
      const interrupted = interruptWhilePlacing(h);
      const running = makeAttestation({ pollTries: 1, pollMs: 1, graceMs: 1 }).run(h.ctx);
      const { problems, ended } = await interrupted;
      expect(problems).toEqual([]);
      expect(twilio.calls.size).toBe(1);
      expect(ended).toEqual([...twilio.calls.keys()]);
      release();
      await running;
    });
  });

  it('does not report a request that got no answer as a cleanup problem', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({ name: 'attestation', twilio, env: { ...TEST_ENV } });
    await using(h, async () => {
      const interrupted = interruptWhilePlacing(h);
      twilio.before('POST', /\/Calls\.json$/, () => {
        throw new Error('socket hang up');
      });
      await makeAttestation({ pollTries: 1, pollMs: 1, graceMs: 1 }).run(h.ctx);
      expect((await interrupted).problems).toEqual([]);
      expect(twilio.ended).toEqual([]);
    });
  });

  it('reports StirStatus when the callback has it, and the call record property', async () => {
    const twilio = new FakeTwilio();
    twilio.callExtras = { stir_verstat: 'TN-Validation-Passed-A' };
    const h = await startHarness({ name: 'attestation', twilio });
    await using(h, async () => {
      twilio.after('POST', /\/Calls\.json$/, (request) => {
        const sid = [...twilio.calls.values()].find((call) => call.from === request.params.From)?.sid as string;
        // Only the call from the Twilio number gets an attestation; the verified caller ID gets none.
        const stir: Record<string, string> =
          request.params.From === TEST_ENV.P0_TWILIO_NUMBER ? { StirStatus: 'A' } : {};
        void h.twilioHook(STATUS, { CallSid: sid, CallStatus: 'completed', ...stir });
      });
      await makeAttestation(waits).run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(finding(h, /attestation: a number on Twilio/)).toBe('MEASURED StirStatus A (from 1 status callback(s))');
      expect(finding(h, /attestation: a verified caller ID/)).toContain(
        'NOTE none of the 1 status callback(s) carried StirStatus',
      );
      expect(finding(h, /the call record, a number on Twilio/)).toBe('MEASURED stir_verstat=TN-Validation-Passed-A');
      expect(verdicts(h.report, 'MANUAL').length).toBe(2);
      const created = twilio.sent('POST', /\/Calls\.json$/);
      expect(created.map((request) => request.params.From)).toEqual([
        TEST_ENV.P0_TWILIO_NUMBER,
        TEST_ENV.P0_VERIFIED_CALLER_ID,
      ]);
      expect(created[0]?.params).toMatchObject({ TimeLimit: '30', To: TEST_ENV.P0_CALLEE_NUMBER });
      expect(created[0]?.params.Twiml).toContain('<Hangup/>');
      // Each call is hung up in the end, whatever its state.
      expect(twilio.ended.length).toBe(2);
      expect(finding(h, /^Outbound STIR\/SHAKEN attestation$/)).toContain('United States and France');
    });
  });

  it('places no call with --call-sid and reads that call instead', async () => {
    const twilio = new FakeTwilio();
    const sid = `CA${'6'.repeat(32)}`;
    twilio.calls.set(sid, { sid, status: 'completed' });
    const h = await startHarness({ name: 'attestation', twilio, args: [`--call-sid=${sid}`] });
    await using(h, async () => {
      await makeAttestation(waits).run(h.ctx);
      expect(twilio.requests.map((request) => request.method)).toEqual(['GET']);
      expect(finding(h, /--call-sid/)).toContain('NOTE the call record has no STIR property');
    });
  });
});

describe('failover-codes', () => {
  const waits = { callMs: 400, secondMs: 60 };

  it('passes when OpenAI hears of the call after an unreachable first address, and restores the trunk', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'failover-codes', twilio });
    await using(h, async () => {
      const before = originationOf(twilio);
      let during: unknown[] = [];
      twilio.after('POST', /\/OriginationUrls$/, (request) => {
        if (request.params.Priority !== '2') return;
        during = originationOf(twilio);
        twilio.calls.set('CA1', {
          sid: 'CA1',
          to: TEST_ENV.P0_TWILIO_NUMBER,
          start_time: new Date().toUTCString(),
        });
        void h.openaiHook(incomingWebhook('live_fake2', { 'Call-ID': 'abc' }));
      });
      await makeFailoverCodes(waits).run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(finding(h, /no response from the first address/)).toContain('PASS');
      expect(finding(h, /time to fail over/)).toMatch(/^MEASURED [01]\.\d s from the call start/);
      expect(during).toEqual([
        ['sip:phase0-unreachable.invalid;transport=tls', 1, 1],
        [OPENAI_SIP, 2, 1],
      ]);
      // No conversation starts: the session is refused at once.
      expect(h.live.actions).toEqual(['reject live_fake2 486']);
      expect(verdicts(h.report, 'NOTE').filter((item) => item.endsWith('(documented)')).length).toBe(3);
      expect(verdicts(h.report, 'PASS')).toContain('Trunk restored');
      expect(originationOf(twilio)).toEqual(before);
    });
  });

  it('with --reject-code, measures whether a second, marked webhook arrives', async () => {
    for (const failsOver of [true, false]) {
      const twilio = withTrunk();
      const h = await startHarness({ name: 'failover-codes', twilio, args: ['--reject-code=503'] });
      await using(h, async () => {
        twilio.after('POST', /\/OriginationUrls$/, (request) => {
          if (request.params.Priority !== '2') return;
          expect(request.params.SipUrl).toBe(`${OPENAI_SIP}?X-P0-Attempt=2`);
          void (async () => {
            await h.openaiHook(incomingWebhook('live_first', {}));
            if (failsOver) await h.openaiHook(incomingWebhook('live_second', { 'X-P0-Attempt': '2' }));
          })();
        });
        await makeFailoverCodes(waits).run(h.ctx);
        const measured = finding(h, /SIP 503$/);
        if (failsOver) {
          expect(measured).toContain('Twilio DID try the next address');
          expect(h.live.actions).toEqual(['reject live_first 503', 'reject live_second 486']);
        } else {
          expect(measured).toContain('Twilio did NOT try the next address');
          expect(h.live.actions).toEqual(['reject live_first 503']);
        }
        expect(originationOf(twilio)).toEqual([[OPENAI_SIP, 7, 3]]);
      });
    }
  });

  it('does not take a late webhook from an earlier run for proof that Twilio failed over', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'failover-codes', twilio });
    await using(h, async () => {
      twilio.after('POST', /\/OriginationUrls$/, (request) => {
        if (request.params.Priority !== '2') return;
        // Nobody called: this is a retried delivery for a call of two hours ago.
        void h.openaiHook(incomingWebhook('live_stale', {}, Math.floor(Date.now() / 1000) - 7_200));
      });
      await makeFailoverCodes({ callMs: 120, secondMs: 30 }).run(h.ctx);
      const item = /no response from the first address$/;
      expect(h.report.findings.filter((f) => item.test(f.item)).map((f) => f.verdict)).toEqual(['NOTE', 'FAIL']);
      expect(finding(h, item)).toContain('from before the run began');
      expect(h.live.actions).toEqual(['reject live_stale 486']);
      expect(verdicts(h.report, 'PASS')).toEqual(['Trunk restored']);
      // The interrupt registration is gone once the check restored the trunk itself.
      expect(h.interrupts.pending).toBe(0);
      expect(existsSync(trunkBeforeFile(h.ctx))).toBe(true);
    });
  });

  it('does not take a late webhook for new because its created_at counts in milliseconds', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'failover-codes', twilio });
    await using(h, async () => {
      twilio.after('POST', /\/OriginationUrls$/, (request) => {
        if (request.params.Priority !== '2') return;
        void h.openaiHook(incomingWebhook('live_stale', {}, Date.now() - 7_200_000));
      });
      await makeFailoverCodes({ callMs: 120, secondMs: 30 }).run(h.ctx);
      const item = /no response from the first address$/;
      expect(h.report.findings.filter((f) => item.test(f.item)).map((f) => f.verdict)).toEqual(['NOTE', 'FAIL']);
      expect(h.live.actions).toEqual(['reject live_stale 486']);
    });
  });

  it('restores the trunk when nobody calls', async () => {
    const twilio = withTrunk();
    const h = await startHarness({ name: 'failover-codes', twilio });
    await using(h, async () => {
      await makeFailoverCodes({ callMs: 30, secondMs: 30 }).run(h.ctx);
      expect(finding(h, /no response from the first address/)).toContain('FAIL');
      expect(verdicts(h.report, 'PASS')).toEqual(['Trunk restored']);
      expect(originationOf(twilio)).toEqual([[OPENAI_SIP, 7, 3]]);
    });
  });
});

describe('twilio-signature', () => {
  const SHARED_KEY = 'shared-key-for-the-test-only';
  const quick = { pollTries: 1, pollMs: 1, graceMs: 30 };

  it('step 1 sends only GETs and always states the documented answer', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({ name: 'twilio-signature', twilio });
    await using(h, async () => {
      await makeTwilioSignature({ fetch: twilio.fetch }).run(h.ctx);
      expect(twilio.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
        'GET /v1/Webhooks/SharedKeys',
        'GET /v1/Webhooks/Settings',
        'GET /v1/Webhooks/Rules',
      ]);
      expect(verdicts(h.report, 'PASS').length).toBe(3);
      expect(finding(h, /^Twilio: a webhook signature method/)).toContain('NOTE documented answer: yes');
    });
  });

  it('--create stops at the first refusal and prints what Twilio said', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({ name: 'twilio-signature', twilio, args: ['--create'] });
    await using(h, async () => {
      await makeTwilioSignature({ fetch: twilio.fetch }).run(h.ctx);
      expect(twilio.sent('POST', /./).map((request) => request.path)).toEqual(['/v1/Webhooks/SharedKeys']);
      expect(finding(h, /create a shared key/)).toContain('Missing required field');
    });
  });

  it('--create keeps a shared key answer out of the output and the recording', async () => {
    const twilio = new FakeTwilio();
    twilio.webhooksPost = { status: 201, body: { id: 'key-1', value: SHARED_KEY } };
    const h = await startHarness({ name: 'twilio-signature', twilio, args: ['--create'] });
    await using(h, async () => {
      await makeTwilioSignature({ fetch: twilio.fetch }).run(h.ctx);
      expect(twilio.sent('POST', /./).map((request) => request.path)).toEqual([
        '/v1/Webhooks/SharedKeys',
        '/v1/Webhooks/Settings',
        '/v1/Webhooks/Rules',
      ]);
      expect(JSON.parse(twilio.sent('POST', /Settings$/)[0]?.body ?? '{}')).toMatchObject({
        type: 'SHARED_KEY',
        algorithm: 'HMAC_SHA256',
        key: 'key-1',
      });
      expect(h.lines.join('\n')).not.toContain(SHARED_KEY);
      const recorded = readFileSync(join(h.dir, TRAFFIC_FILE), 'utf8').split('\n');
      // Only the SharedKeys answer is withheld; the settings answer of the fake repeats the body on purpose.
      expect(recorded.filter((line) => line.includes('/SharedKeys')).join('\n')).not.toContain(SHARED_KEY);
      expect(recorded.filter((line) => line.includes('/SharedKeys')).join('\n')).toContain('properties: id, value');
    });
  });

  it('--create prints the IDs it made and the option that removes them', async () => {
    const twilio = new FakeTwilio();
    twilio.webhooksPostBy = {
      SharedKeys: { status: 201, body: { id: 'key-1', value: SHARED_KEY } },
      Settings: { status: 201, body: { id: 'set-2' } },
      Rules: { status: 201, body: { id: 'rule-3' } },
    };
    const h = await startHarness({ name: 'twilio-signature', twilio, args: ['--create'] });
    await using(h, async () => {
      await makeTwilioSignature({ fetch: twilio.fetch }).run(h.ctx);
      expect(h.lines).toContain('  Created on the account: key key-1, setting set-2, rule rule-3.');
      expect(h.lines).toContain(
        '  To remove them again: twilio-signature --remove=rule:rule-3,setting:set-2,key:key-1',
      );
      expect(finding(h, /what --create left on the account$/)).toContain('twilio-teardown does not remove them');
      expect(h.lines.join('\n')).not.toContain(SHARED_KEY);
    });
    // Stopped half way: what does exist is still named.
    twilio.webhooksPostBy.Settings = { status: 400, body: { message: 'Missing required field' } };
    const half = await startHarness({ name: 'twilio-signature', twilio, args: ['--create'] });
    await using(half, async () => {
      await makeTwilioSignature({ fetch: twilio.fetch }).run(half.ctx);
      expect(half.lines).toContain('  To remove them again: twilio-signature --remove=key:key-1');
    });
  });

  it('--remove deletes the rule, then the setting, then the key, and nothing else', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({
      name: 'twilio-signature',
      twilio,
      args: ['--remove=key:key-1,rule:rule-3,setting:set-2'],
    });
    await using(h, async () => {
      await makeTwilioSignature({ fetch: twilio.fetch }).run(h.ctx);
      expect(twilio.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
        'DELETE /v1/Webhooks/Rules/rule-3',
        'DELETE /v1/Webhooks/Settings/set-2',
        'DELETE /v1/Webhooks/SharedKeys/key-1',
      ]);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(verdicts(h.report, 'PASS').length).toBe(3);
    });
    const bad = await startHarness({ name: 'twilio-signature', twilio: new FakeTwilio(), args: ['--remove=key-1'] });
    await using(bad, async () => {
      await makeTwilioSignature({ fetch: bad.twilio.fetch }).run(bad.ctx);
      expect(finding(bad, /remove what --create made$/)).toContain('FAIL use --remove=rule:ID,setting:ID,key:ID');
      expect(bad.twilio.requests).toEqual([]);
    });
  });

  async function verifyRun(key: string): Promise<Harness> {
    const twilio = new FakeTwilio();
    const h = await startHarness({
      name: 'twilio-signature',
      twilio,
      args: ['--verify-key-id=key-1', '--key-env=P0_TEST_SHARED_KEY'],
    });
    twilio.after('POST', /\/Calls\.json$/, () => {
      const path = '/hooks/twilio/signature-status';
      const params = { CallSid: [...twilio.calls.keys()][0] ?? '', CallStatus: 'completed' };
      void h.twilioHook(path, params, {
        'x-twilio-webhooks-signature-settings': 'key=key-1,algorithm=HMAC_SHA256',
        'x-twilio-signature': twilioSignature(key, `${ORIGIN}${path}`, params, 'sha256'),
      });
    });
    await makeTwilioSignature({ fetch: twilio.fetch, processEnv: { P0_TEST_SHARED_KEY: SHARED_KEY }, ...quick }).run(
      h.ctx,
    );
    return h;
  }

  it('hangs up the call that a request still in flight places, when the run is interrupted right then', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({
      name: 'twilio-signature',
      twilio,
      args: ['--verify-key-id=key-1', '--key-env=P0_TEST_SHARED_KEY'],
    });
    await using(h, async () => {
      const release = heldSleep(h);
      const interrupted = interruptWhilePlacing(h);
      const running = makeTwilioSignature({
        fetch: twilio.fetch,
        processEnv: { P0_TEST_SHARED_KEY: SHARED_KEY },
        ...quick,
      }).run(h.ctx);
      const { problems, ended } = await interrupted;
      expect(problems).toEqual([]);
      expect(twilio.calls.size).toBe(1);
      expect(ended).toEqual([...twilio.calls.keys()]);
      release();
      await running;
    });
  });

  it('verifies a status callback with the shared key, without the auth token', async () => {
    const h = await verifyRun(SHARED_KEY);
    await using(h, async () => {
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(finding(h, /signed with the shared key$/)).toBe(
        'PASS 1 of 1 verified with the shared key (key as given, sha256)',
      );
      expect(h.twilio.ended.length).toBe(1);
      expect(h.lines.join('\n')).not.toContain(SHARED_KEY);
    });
  });

  it('fails when the callback was signed with another key', async () => {
    const h = await verifyRun('some-other-key-entirely');
    await using(h, async () => {
      expect(finding(h, /signed with the shared key$/)).toContain('FAIL 0 of 1 verified');
    });
  });
});

describe('doctor', () => {
  /** Reaches the recorder directly, and through the "tunnel" by sending its origin to the local port. */
  const tunnel = (h: Harness, up = true): Fetch =>
    ((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(ORIGIN)) {
        if (!up) return Promise.resolve(new Response('bad gateway', { status: 502 }));
        return fetch(url.replace(ORIGIN, `http://127.0.0.1:${h.recorder.port}`), init);
      }
      return fetch(url, init);
    }) as Fetch;
  const asRaw = (env: Partial<Env>): Record<string, string> =>
    Object.fromEntries(Object.entries(env).map(([name, value]) => [name, String(value)]));

  it('passes every item when everything is in place', async () => {
    const twilio = withTrunk();
    twilio.trunks.get(TRUNK)?.credentialLists.push({ sid: `CL${'7'.repeat(32)}` });
    const h = await startHarness({ name: 'doctor', twilio });
    await using(h, async () => {
      await makeDoctor({ fetch: tunnel(h), readEnv: () => ({}) }).run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(verdicts(h.report, 'PASS')).toEqual([
        ...Object.keys(TEST_ENV),
        'The recorder answers on the local port',
        'The tunnel reaches the recorder',
        'The OpenAI key works',
        'The Twilio API key works',
        'The Twilio account is not a trial',
        'P0_TWILIO_NUMBER belongs to the account and takes voice calls',
        'The test trunk is ready',
      ]);
      expect(verdicts(h.report, 'MANUAL')).toEqual(['The OpenAI webhook endpoint']);
      expect(twilio.requests.every((request) => request.method === 'GET')).toBe(true);
    });
  });

  it('reports FAIL lines for missing and malformed variables without printing any value', async () => {
    const twilio = new FakeTwilio();
    const h = await startHarness({ name: 'doctor', twilio, env: {} });
    await using(h, async () => {
      const raw = asRaw({
        ...TEST_ENV,
        P0_TWILIO_NUMBER: '+14155550150',
        P0_CALLEE_NUMBER: '4155550101',
        OPENAI_PROJECT_ID: 'phase0test-wrong',
      });
      for (const name of ['OPENAI_API_KEY', 'TWILIO_API_KEY_SECRET', 'P0_TRUNK_SID', 'P0_SECOND_NUMBER'])
        delete raw[name];
      await makeDoctor({ fetch: tunnel(h), readEnv: () => raw }).run(h.ctx);
      expect(finding(h, /^OPENAI_API_KEY$/)).toBe('FAIL not set');
      expect(finding(h, /^P0_CALLEE_NUMBER$/)).toBe('FAIL must be a phone number in E.164, such as +14155550100');
      expect(finding(h, /^OPENAI_PROJECT_ID$/)).toContain('FAIL must be an OpenAI project ID');
      expect(finding(h, /^P0_SECOND_NUMBER$/)).toBe('NOTE not set (optional)');
      expect(finding(h, /^The OpenAI key works$/)).toBe('FAIL not checked: OPENAI_API_KEY must be set first');
      expect(finding(h, /^The Twilio API key works$/)).toContain('FAIL not checked: TWILIO_API_KEY_SECRET');
      expect(finding(h, /^The test trunk is ready$/)).toContain('P0_TRUNK_SID');
      // No client was used without its credentials.
      expect(twilio.requests).toEqual([]);
      const printed = h.lines.join('\n');
      for (const value of Object.values(raw)) {
        if (value.length >= 6) expect(printed).not.toContain(value);
      }
      expect(printed).not.toContain('phase0test-wrong');
    });
  });

  it('checks the recorder when the optional P0_PORT is not set', async () => {
    const twilio = withTrunk();
    twilio.trunks.get(TRUNK)?.credentialLists.push({ sid: `CL${'7'.repeat(32)}` });
    const { P0_PORT: _port, ...withoutPort } = TEST_ENV;
    const h = await startHarness({ name: 'doctor', twilio, env: withoutPort });
    await using(h, async () => {
      await makeDoctor({ fetch: tunnel(h), readEnv: () => ({}) }).run(h.ctx);
      expect(finding(h, /^P0_PORT$/)).toBe('NOTE not set (optional)');
      expect(finding(h, /^The recorder answers on the local port$/)).toContain('PASS port');
      expect(finding(h, /^The tunnel reaches the recorder$/)).toContain('PASS');
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
    });
  });

  it('builds its own clients when the context holds no variables, as under the CLI', async () => {
    const twilio = withTrunk();
    twilio.trunks.get(TRUNK)?.credentialLists.push({ sid: `CL${'7'.repeat(32)}` });
    const h = await startHarness({ name: 'doctor', twilio, env: {} });
    await using(h, async () => {
      const asked: string[] = [];
      const vendors: Fetch = ((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        asked.push(new URL(url).host);
        if (url === 'https://api.openai.com/v1/models')
          return Promise.resolve(new Response('{"data":[]}', { status: 200 }));
        return twilio.fetch(input, init);
      }) as Fetch;
      await makeDoctor({ fetch: tunnel(h), vendorFetch: vendors, readEnv: () => asRaw(TEST_ENV) }).run(h.ctx);
      expect(verdicts(h.report, 'FAIL')).toEqual([]);
      expect(verdicts(h.report, 'PASS')).toContain('The OpenAI key works');
      expect(verdicts(h.report, 'PASS')).toContain('The test trunk is ready');
      expect(asked).toContain('api.openai.com');
    });
  });

  it('fails a trial account, a tunnel that is down and a trunk that is not ready', async () => {
    const twilio = new FakeTwilio();
    twilio.accountType = 'Trial';
    twilio.addTrunk(TRUNK, { secure: false, domain_name: 'other.pstn.twilio.com' });
    twilio.incomingNumbers.length = 0;
    const h = await startHarness({ name: 'doctor', twilio });
    await using(h, async () => {
      await makeDoctor({ fetch: tunnel(h, false), readEnv: () => ({}) }).run(h.ctx);
      expect(finding(h, /^The tunnel reaches the recorder$/)).toContain('FAIL HTTP 502');
      expect(finding(h, /not a trial$/)).toContain('a trial account can call only verified numbers');
      expect(finding(h, /^P0_TWILIO_NUMBER belongs/)).toBe('FAIL the account holds no such number');
      expect(finding(h, /^The test trunk is ready$/)).toBe(
        'FAIL it is not secure (SRTP and TLS); its termination domain is not P0_TRUNK_DOMAIN; it has no credential list',
      );
    });
  });

  it('names who answered in place of the recorder, from the status, an ngrok error code and the server name only', async () => {
    const twilio = withTrunk();
    twilio.trunks.get(TRUNK)?.credentialLists.push({ sid: `CL${'7'.repeat(32)}` });
    const h = await startHarness({ name: 'doctor', twilio });
    await using(h, async () => {
      const page =
        '<html><body>Blocked on workstation-of-someone. ERR_NGROK_3200: the endpoint is offline.</body></html>';
      const filtered: Fetch = ((input: string | URL | Request, init?: RequestInit) => {
        if (String(input).startsWith(ORIGIN))
          return Promise.resolve(new Response(page, { status: 403, headers: { server: 'example-filter/2.1' } }));
        return tunnel(h)(input, init);
      }) as Fetch;
      await makeDoctor({ fetch: filtered, readEnv: () => ({}) }).run(h.ctx);
      const line = finding(h, /^The tunnel reaches the recorder$/);
      expect(line).toContain('FAIL HTTP 403');
      expect(line).toContain("ngrok's error ERR_NGROK_3200 (https://ngrok.com/docs/errors/err_ngrok_3200)");
      expect(line).toContain('from a server that calls itself "example-filter/2.1"');
      expect(line).toContain(`Point the tunnel at 127.0.0.1:${h.recorder.port}`);
      expect(line).not.toContain('workstation-of-someone');
      expect(h.lines.join('\n')).not.toContain('workstation-of-someone');
    });
  });

  it('prints at most 60 characters of a server name', () => {
    const answer = describeAnswer(new Response('', { status: 404, headers: { server: `x${'y'.repeat(99)}` } }), '');
    expect(answer).toBe(
      `HTTP 404, from a server that calls itself "x${'y'.repeat(59)}", and not the recorder's answer`,
    );
    expect(describeAnswer(new Response('', { status: 502 }), 'bad gateway')).toBe(
      "HTTP 502, and not the recorder's answer",
    );
  });
});
