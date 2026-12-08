// The OpenAI checks against a local fake of the Live API: what each one sends, what it reports, that
// it hangs up, and that nothing secret reaches the recording. No vendor is called.

import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { commentaryEventId, counted, decide, delegationSamples, runDelegation } from '../src/checks/delegation.ts';
import { CHECKS } from '../src/checks/index.ts';
import { CALL_TIMING } from '../src/checks/live-common.ts';
import { openingLatencies, runOpening } from '../src/checks/opening.ts';
import { codecFields, runOutA } from '../src/checks/out-a.ts';
import { runReattach } from '../src/checks/reattach.ts';
import { runSoak } from '../src/checks/soak.ts';
import { runStoreFalse, wavInfo } from '../src/checks/store-false.ts';
import { runWebhookByApi } from '../src/checks/webhook-by-api.ts';
import { type CheckContext, Interrupts } from '../src/context.ts';
import type { Env } from '../src/env.ts';
import { FixtureWriter, TRAFFIC_FILE } from '../src/fixture.ts';
import type { Fetch } from '../src/http.ts';
import { LiveApi, type LiveEvent } from '../src/openai-live.ts';
import { Redactor } from '../src/redact.ts';
import { type Finding, Report } from '../src/report.ts';
import { TwilioApi } from '../src/twilio.ts';
import { type FakeLive, type FakeLiveOptions, type FakeSession, fakeWav, startFakeLive } from './support/live-fake.ts';

// Made up for the tests: none of these is a credential or a subscriber's number.
const API_KEY = 'sk-phase0-test-key-not-real-0000';
const TRUNK_PASSWORD = 'Fictional-Trunk-Pass-0001';
const KEY_SECRET = 'fictional-twilio-key-secret-0001';
const CALLER = '+14155550167';
const CALLEE = '+14155550142';
const ACCOUNT = `AC${'0'.repeat(31)}1`;
const LEG = `CA${'0'.repeat(31)}2`;

const FAST = { ...CALL_TIMING, attachMs: 1_000, answerMs: 400, capMs: 5_000, closeMs: 500 };

interface Harness {
  ctx: CheckContext;
  fake: FakeLive;
  findings: Finding[];
  /** Every `say` line. */
  said: string[];
  interrupts: Interrupts;
  twilioCalls: string[];
  traffic(): string;
  close(): Promise<void>;
}

async function harness(
  args: readonly string[],
  options: FakeLiveOptions,
  extra: { answer?: string; twilio?: (url: string) => { status: number; json: unknown } | undefined } = {},
): Promise<Harness> {
  const fake = await startFakeLive(options);
  const dir = mkdtempSync(join(tmpdir(), 'phase0-checks-'));
  const redactor = new Redactor({
    secrets: { OPENAI_API_KEY: API_KEY, P0_TRUNK_PASSWORD: TRUNK_PASSWORD, TWILIO_API_KEY_SECRET: KEY_SECRET },
  });
  const writer = new FixtureWriter(dir, redactor);
  const report = new Report('test', 'test', () => {});
  const twilioCalls: string[] = [];
  const said: string[] = [];
  const interrupts = new Interrupts();
  const twilioFetch = (async (input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
    const url = String(input);
    twilioCalls.push(`${init?.method ?? 'GET'} ${url}`);
    const reply = extra.twilio?.(url) ?? { status: 404, json: { code: 20404, message: 'Not found (fake)' } };
    return new Response(JSON.stringify(reply.json), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as Fetch;
  const env = {
    OPENAI_API_KEY: API_KEY,
    OPENAI_PROJECT_ID: 'proj_phase0fake',
    TWILIO_ACCOUNT_SID: ACCOUNT,
    TWILIO_API_KEY_SID: `SK${'0'.repeat(32)}`,
    TWILIO_API_KEY_SECRET: KEY_SECRET,
    P0_TRUNK_DOMAIN: 'phase0-test.pstn.twilio.com',
    P0_TRUNK_USERNAME: 'phase0-user',
    P0_TRUNK_PASSWORD: TRUNK_PASSWORD,
    P0_TWILIO_NUMBER: CALLER,
    P0_CALLEE_NUMBER: CALLEE,
  } as Env;
  const ctx: CheckContext = {
    env,
    args,
    writer,
    redactor,
    report,
    live: new LiveApi(writer, API_KEY, { restBase: fake.restBase, wsBase: fake.wsBase }),
    twilio: new TwilioApi(writer, ACCOUNT, env.TWILIO_API_KEY_SID, KEY_SECRET, twilioFetch),
    recorder: () => Promise.reject(new Error('these checks do not use the recorder')),
    ask: () => Promise.resolve(extra.answer ?? ''),
    say: (line) => said.push(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onInterrupt: (cleanup) => interrupts.add(cleanup),
  };
  return {
    ctx,
    fake,
    findings: report.findings,
    said,
    interrupts,
    twilioCalls,
    traffic: () => readFileSync(join(dir, TRAFFIC_FILE), 'utf8'),
    close: () => fake.close(),
  };
}

/** Emits each event after its delay, unless the session has closed by then. */
function script(session: FakeSession, steps: ReadonlyArray<[number, Record<string, unknown>]>): void {
  for (const [after, event] of steps)
    setTimeout(() => {
      if (!session.closed) session.emit(event);
    }, after);
}

/** A usage event every 10 ms until the session closes, so every attachment has something to receive. */
function ticking(session: FakeSession): void {
  let seconds = 0;
  const timer = setInterval(() => {
    if (session.closed) clearInterval(timer);
    else session.emit({ type: 'session.usage.updated', usage: { seconds: ++seconds } });
  }, 10);
}

const audio = { type: 'session.output_audio.delta', delta: 'AAAA', start_ms: 0, end_ms: 20 };
const heard = { type: 'session.input_transcript.delta', delta: 'hello', start_ms: 0, end_ms: 400 };
const answeredCall: ReadonlyArray<[number, Record<string, unknown>]> = [
  [5, { type: 'transport.ringing' }],
  [15, { type: 'transport.answered' }],
];

function details(findings: readonly Finding[], verdict: string, item?: string): string[] {
  return findings.filter((f) => f.verdict === verdict && (item === undefined || f.item === item)).map((f) => f.detail);
}

function event(type: string, ms: number, raw: Record<string, unknown> = {}): LiveEvent {
  return { type, ms, raw: { type, ...raw } };
}

const OUT_A_FAST = { ...FAST, ringMs: 40, talkMs: 60, twilioSettleMs: 1, twilioTries: 2 };

describe('out-a', () => {
  it('reports ringing, answer and usage, hangs up, and records no secret or passed-in number', async () => {
    const h = await harness(
      ['--scenario=answer'],
      {
        usageSeconds: 3,
        onCreate: (session) =>
          script(session, [
            ...answeredCall,
            [25, { type: 'session.usage.updated', usage: { seconds: 1 } }],
            [30, audio],
          ]),
      },
      {
        answer: '(415) 555-0167',
        twilio: (url) =>
          url.includes('/Calls.json')
            ? {
                status: 200,
                json: {
                  calls: [
                    {
                      sid: LEG,
                      direction: 'trunking-terminating',
                      status: 'completed',
                      duration: '3',
                      price: null,
                      price_unit: 'USD',
                      start_time: new Date(Date.now() + 1_000).toUTCString(),
                    },
                  ],
                },
              }
            : url.includes('/Summary')
              ? { status: 200, json: { carrier_edge: { properties: { codec_name: 'pcmu' } } } }
              : undefined,
      },
    );
    try {
      await runOutA(h.ctx, OUT_A_FAST);
      const placing = 'GPT-Live outbound through Twilio termination';
      expect(details(h.findings, 'PASS', placing).join()).toMatch(/answered 201/);
      const measured = details(h.findings, 'MEASURED', placing).join('\n');
      expect(measured).toMatch(/transport\.ringing \d+ ms after the create request/);
      expect(measured).toMatch(/transport\.answered \d+ ms after the create request/);
      expect(measured).toMatch(/status="completed", duration="3", price=null/);
      const billed = details(h.findings, 'MEASURED', 'whether ringing is billed').join('\n');
      expect(billed).toMatch(/1 s at \d+ ms/);
      expect(billed).toMatch(/final usage 3 s/);
      expect(details(h.findings, 'MEASURED', 'codec (PCMU/PCMA or Opus)').join()).toContain('codec_name="pcmu"');
      expect(details(h.findings, 'PASS', 'caller ID')).toEqual([
        'the number the phone displayed is P0_TWILIO_NUMBER, in a national form',
      ]);
      // What the operator typed, and the number it was compared with, are in no finding and no line.
      const printed = `${JSON.stringify(h.findings)}\n${h.said.join('\n')}`;
      for (const part of ['(415)', '555-0167', '5550167']) expect(printed.includes(part)).toBe(false);
      // The real leg SID is printed for the operator to copy into the next check.
      expect(h.said.join('\n')).toContain(`attestation --call-sid=${LEG}`);
      // The check ended the call itself, so nothing is left registered for an interrupt.
      expect(h.interrupts.pending).toBe(0);
      expect(h.fake.sessions).toHaveLength(1);
      expect(h.fake.sessions[0]?.hangups).toBe(1);
      const sent = h.fake.sessions[0]?.created as {
        session: { store: boolean };
        transport: { trunk: { provider_url: string } };
      };
      expect(sent.session.store).toBe(false);
      expect(sent.transport.trunk.provider_url).toBe('sips:phase0-test.pstn.twilio.com:5061');

      const traffic = h.traffic();
      for (const secret of [API_KEY, TRUNK_PASSWORD, KEY_SECRET, CALLER, CALLEE, CALLEE.slice(1), 'AAAA'])
        expect(traffic.includes(secret)).toBe(false);
      expect(traffic).toContain('"kind":"sideband"');
    } finally {
      await h.close();
    }
  });

  it('compares a typed caller ID without repeating it, whether it matches or not', async () => {
    const run = async (answer: string) => {
      const h = await harness(
        ['--scenario=answer'],
        { onCreate: (session) => script(session, answeredCall) },
        { answer },
      );
      try {
        await runOutA(h.ctx, OUT_A_FAST);
        return {
          caller: h.findings.filter((f) => f.item === 'caller ID'),
          printed: `${JSON.stringify(h.findings)}\n${h.said.join('\n')}`,
        };
      } finally {
        await h.close();
      }
    };
    // Bare national digits: the form the redactor cannot tell from any other number.
    const national = await run(CALLER.slice(2));
    expect(national.caller.map((f) => f.verdict)).toEqual(['PASS']);
    expect(national.printed.includes(CALLER.slice(2))).toBe(false);
    const full = await run(CALLER);
    expect(full.caller[0]?.detail).toBe('the number the phone displayed is P0_TWILIO_NUMBER, with its country code');
    expect(full.printed.includes(CALLER.slice(1))).toBe(false);
    // Another number (the callee's, here): a FAIL that names neither.
    const other = await run(CALLEE.slice(2));
    expect(other.caller.map((f) => f.verdict)).toEqual(['FAIL']);
    expect(other.caller[0]?.detail).toContain('10 digits typed');
    expect(other.printed.includes(CALLEE.slice(2))).toBe(false);
    expect(other.printed.includes(CALLER.slice(2))).toBe(false);
    const skipped = await run('');
    expect(skipped.caller.map((f) => f.verdict)).toEqual(['MANUAL']);
    expect(skipped.printed.includes(CALLER.slice(2))).toBe(false);
  });

  it('hangs the call up when the run is interrupted while the phone rings', async () => {
    const h = await harness(['--scenario=answer'], {
      onCreate: (session) => script(session, [[5, { type: 'transport.ringing' }]]),
    });
    try {
      const running = runOutA(h.ctx, { ...OUT_A_FAST, answerMs: 2_000 });
      // The call exists, its sideband is attached and the check waits for an answer: Ctrl+C now.
      const until = Date.now() + 1_000;
      while ((h.fake.sessions[0]?.attaches ?? 0) === 0 && Date.now() < until)
        await new Promise((r) => setTimeout(r, 2));
      expect(h.interrupts.pending).toBe(1);
      // Nothing but an interrupt hangs up before the 2 s wait for an answer is over.
      expect(h.fake.sessions[0]?.hangups).toBe(0);
      expect(await h.interrupts.run(1_000)).toEqual([]);
      // At least once: the check, which sees the session close, hangs up as well and may have by now.
      expect(h.fake.sessions[0]?.hangups).toBeGreaterThanOrEqual(1);
      await running;
      expect(h.interrupts.pending).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('hangs up the call that a request still in flight places, when the run is interrupted right then', async () => {
    const h = await harness(['--scenario=answer'], {
      onCreate: (session) => script(session, [[5, { type: 'transport.ringing' }]]),
    });
    try {
      const place = h.ctx.live.placeSipCall.bind(h.ctx.live);
      let interrupted: Promise<string[]> | null = null;
      let sessionsAtInterrupt = -1;
      h.ctx.live.placeSipCall = (...args) => {
        // Ctrl+C before the request that places the call has gone out: no session exists yet.
        sessionsAtInterrupt = h.fake.sessions.length;
        interrupted = h.interrupts.run(1_000);
        return place(...args);
      };
      const running = runOutA(h.ctx, { ...OUT_A_FAST, answerMs: 2_000 });
      while (interrupted === null) await new Promise((r) => setTimeout(r, 1));
      expect(await interrupted).toEqual([]);
      expect(sessionsAtInterrupt).toBe(0);
      // The cleanup waited for the request, and hung up the call it placed.
      expect(h.fake.sessions).toHaveLength(1);
      expect(h.fake.sessions[0]?.hangups).toBeGreaterThanOrEqual(1);
      await running;
    } finally {
      await h.close();
    }
  });

  it('asks only out-a for Twilio credentials among the checks that place an OpenAI call', () => {
    const needs = (name: string) => CHECKS.find((check) => check.name === name)?.needs ?? [];
    const twilio = ['TWILIO_ACCOUNT_SID', 'TWILIO_API_KEY_SID', 'TWILIO_API_KEY_SECRET'];
    const call = [
      'OPENAI_API_KEY',
      'P0_CALLEE_NUMBER',
      'P0_TRUNK_DOMAIN',
      'P0_TRUNK_PASSWORD',
      'P0_TRUNK_USERNAME',
      'P0_TWILIO_NUMBER',
    ];
    for (const name of ['delegation', 'opening', 'reattach', 'store-false'])
      expect([...needs(name)].sort()).toEqual(call);
    expect([...needs('out-a')].sort()).toEqual([...call, ...twilio].sort());
  });

  it('reports FAIL when the create request is answered 502, and does not send it again', async () => {
    const h = await harness([], {
      create: () => ({ status: 502, json: { error: { code: 'transport_setup_failed', message: 'SIP setup failed' } } }),
    });
    try {
      await runOutA(h.ctx, OUT_A_FAST);
      expect(h.findings).toHaveLength(1);
      expect(h.findings[0]?.verdict).toBe('FAIL');
      expect(h.findings[0]?.detail).toMatch(/502.*transport_setup_failed: SIP setup failed/);
      expect(h.fake.requests.filter((r) => r === 'POST /live/sessions')).toHaveLength(1);
      expect(h.twilioCalls).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('reports the code of transport.failed', async () => {
    const h = await harness(['--scenario=decline'], {
      onCreate: (session) => {
        script(session, [
          [5, { type: 'transport.ringing' }],
          [15, { type: 'transport.failed', error: { code: 'sip_603', message: 'Decline' } }],
        ]);
        setTimeout(() => session.end('remote_hangup'), 25);
      },
    });
    try {
      await runOutA(h.ctx, OUT_A_FAST);
      expect(details(h.findings, 'MEASURED', 'transport.failed codes').join()).toMatch(
        /scenario decline: code sip_603, message "Decline"/,
      );
      expect(details(h.findings, 'MEASURED', 'whether ringing is billed').join()).toMatch(/above zero with no answer/);
      // With no number typed, the caller ID is left as the operator's step.
      expect(h.findings.find((f) => f.item === 'caller ID')?.detail).toMatch(/^compare what the phone displayed/);
      expect(h.fake.sessions[0]?.hangups).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('dials a fictional number for scenario unassigned and rejects an unknown scenario', async () => {
    const h = await harness(['--scenario=unassigned'], {
      create: () => ({ status: 504, json: { error: { message: 'timed out' } } }),
    });
    const bad = await harness(['--scenario=nonsense'], {});
    try {
      await runOutA(h.ctx, OUT_A_FAST);
      await runOutA(bad.ctx, OUT_A_FAST);
      expect(bad.fake.requests).toHaveLength(0);
      expect(bad.findings[0]?.verdict).toBe('FAIL');
      // The request is recorded redacted, so the fake number shows as the redactor's stand-in.
      expect(h.findings[0]?.detail).toMatch(/504/);
      expect(h.traffic()).toContain('+141555501');
    } finally {
      await h.close();
      await bad.close();
    }
  });

  it('finds codec keys anywhere in a summary', () => {
    expect(codecFields({ a: { codec_name: 'pcmu', b: [{ Codec: 0 }] }, c: 1 })).toEqual([
      'a.codec_name="pcmu"',
      'a.b.0.Codec=0',
    ]);
  });
});

describe('reattach', () => {
  const timing = { ...FAST, holdMs: 40, gapMs: 20, eventMs: 400, bothMs: 60 };
  const row = 'Sideband re-attach from another runner mid-call';

  it('passes when the second channel is replayed events and its instruction is acknowledged', async () => {
    const h = await harness([], {
      onCreate: (session) => {
        script(session, answeredCall);
        ticking(session);
      },
    });
    try {
      await runReattach(h.ctx, timing);
      expect(details(h.findings, 'PASS', row).join('\n')).toMatch(/session\.instructions\.append was acknowledged/);
      const replay = details(h.findings, 'MEASURED', row).join('\n');
      expect(Number(/received (\d+) event\(s\) that runner-a had already seen/.exec(replay)?.[1])).toBeGreaterThan(0);
      expect(details(h.findings, 'MEASURED', `${row}: two attachments at once`).join()).toMatch(/both receive events/);
      const session = h.fake.sessions[0];
      expect(session?.attaches).toBe(3);
      expect(session?.received.map((e) => e.type)).toEqual(['session.instructions.append', 'session.close']);
      expect(session?.hangups).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('measures one attachment at a time when a new one closes the old', async () => {
    const h = await harness([], {
      singleAttachment: true,
      onCreate: (session) => {
        script(session, answeredCall);
        ticking(session);
      },
    });
    try {
      await runReattach(h.ctx, timing);
      expect(details(h.findings, 'MEASURED', `${row}: two attachments at once`).join()).toMatch(
        /one attachment at a time/,
      );
      expect(h.fake.sessions[0]?.hangups).toBe(1);
    } finally {
      await h.close();
    }
  });
});

describe('store-false', () => {
  const timing = { ...FAST, talkMs: 20, pollMs: 5, pollTotalMs: 15 };
  const row = 'store: false on GPT-Live: the recording download and the sideband still work';
  const stored = (session: FakeSession) => (session.created.session as { store?: boolean }).store === true;

  it('fails the row when the store:false recording answers 404', async () => {
    const h = await harness([], {
      onCreate: (session) => script(session, answeredCall),
      content: (session) =>
        stored(session) ? { status: 200, bytes: fakeWav(2) } : { status: 404, json: { error: { message: 'none' } } },
    });
    try {
      await runStoreFalse(h.ctx, timing);
      expect(h.fake.sessions.map(stored)).toEqual([false, true]);
      expect(details(h.findings, 'PASS', 'store: false on GPT-Live: the sideband').join()).toMatch(
        /transport\.answered among them/,
      );
      expect(details(h.findings, 'MEASURED', 'store: false on GPT-Live: the recording download').join()).toMatch(
        /status codes seen: 404, 404, 404/,
      );
      expect(details(h.findings, 'MEASURED', 'store: true (comparison): the recording download').join()).toMatch(
        /60 bytes, a RIFF\/WAVE file, 2 channel\(s\)/,
      );
      expect(details(h.findings, 'FAIL', row).join()).toMatch(/needs storage enabled/);
      expect(h.fake.sessions.map((s) => s.hangups)).toEqual([1, 1]);
    } finally {
      await h.close();
    }
  });

  it('passes the row when the store:false recording is a WAV', async () => {
    const h = await harness(['--only=false'], {
      onCreate: (session) => script(session, answeredCall),
      content: () => ({ status: 200, bytes: fakeWav(2) }),
    });
    try {
      await runStoreFalse(h.ctx, timing);
      expect(h.fake.sessions).toHaveLength(1);
      expect(details(h.findings, 'PASS', row)).toHaveLength(1);
      expect(details(h.findings, 'FAIL')).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('reads a WAV header', () => {
    expect(wavInfo(fakeWav(2))).toEqual({ riff: true, channels: 2 });
    expect(wavInfo(new Uint8Array([1, 2, 3]))).toEqual({ riff: false, channels: null });
  });
});

describe('delegation', () => {
  const created = (ms: number, target: string) =>
    event('session.delegation.created', ms, { delegation: { id: `d${ms}`, type: 'delegation', target } });

  it('takes samples from scripted event times', () => {
    const samples = delegationSamples([
      event('session.output_audio.delta', 100),
      event('session.input_transcript.delta', 900),
      event('session.input_transcript.delta', 1_000),
      created(1_200, 'client'),
      event('session.output_audio.delta', 1_500),
      event('session.output_audio.delta', 1_520),
      // The second question: the agent is still speaking, and no transcript came since the first.
      event('session.output_audio.delta', 2_900),
      created(3_000, 'client'),
      event('session.output_audio.delta', 3_250),
      created(5_000, 'client'),
    ]);
    const anchor = 'session.delegation.created';
    expect(samples).toEqual([
      { target: 'client', toFirstAudioMs: 300, anchor, toAudioMs: 300, fromQuestionMs: 500, alreadySpeaking: false },
      { target: 'client', toFirstAudioMs: 250, anchor, toAudioMs: 250, fromQuestionMs: null, alreadySpeaking: true },
      { target: 'client', toFirstAudioMs: null, anchor, toAudioMs: null, fromQuestionMs: null, alreadySpeaking: false },
    ]);
    // A sample taken while the agent was speaking may be timing filler: it stays out of the medians.
    expect(counted(samples).map((sample) => sample.toAudioMs)).toEqual([300, null]);
  });

  it('times the answer from the audio after the acknowledgement or the response event, not from filler', () => {
    const acknowledged = (ms: number, delegationMs: number) =>
      event('session.commentary.appended', ms, { client_event_id: commentaryEventId(`d${delegationMs}`) });
    const responded = (ms: number, delegationMs: number) =>
      event('response.event', ms, { delegation_id: `d${delegationMs}`, event: { type: 'response.created' } });
    const samples = delegationSamples([
      event('session.input_transcript.delta', 900),
      created(1_000, 'client'),
      // "Let me check": audio before the vendor has taken the script's answer.
      event('session.output_audio.delta', 1_050),
      // The acknowledgement of some other event does not count.
      event('session.commentary.appended', 1_060, { client_event_id: 'p0_main_7' }),
      acknowledged(1_100, 1_000),
      event('session.output_audio.delta', 1_400),
      created(2_000, 'responses'),
      event('session.output_audio.delta', 2_040),
      responded(2_300, 9_999),
      responded(2_500, 2_000),
      responded(2_600, 2_000),
      event('session.output_audio.delta', 2_900),
      // No response.event for this one: its audio cannot be told from filler.
      created(4_000, 'responses'),
      event('session.output_audio.delta', 4_100),
    ]);
    expect(samples.map((s) => [s.anchor, s.toFirstAudioMs, s.toAudioMs, s.fromQuestionMs])).toEqual([
      ['session.commentary.appended', 50, 400, 500],
      ['response.event', 40, 900, null],
      [null, 100, null, null],
    ]);
  });

  it('applies the 300 ms rule to the medians', () => {
    expect(decide([200, 100, 300], [500, 400, 900]).choice).toBe('client');
    expect(decide([200, 100, 300], [500, 400, 900]).detail).toMatch(/median 200 ms .* 500 ms .* 300 ms faster/);
    expect(decide([201, 100, 300], [500, 400, 900]).choice).toBe('responses');
    expect(decide([900, 900, 900], [100, 100, 100]).choice).toBe('responses');
    expect(decide([100, 100], [900, 900, 900]).choice).toBe('undecided');
    expect(decide([100, 100, 100], []).detail).toMatch(/not enough to decide/);
  });

  it('answers client delegations at once and reports each sample and a verdict', async () => {
    const delegate = (session: FakeSession, n: number) => {
      const mode = (session.created.session as { delegation: { type: string } }).delegation.type;
      session.emit(heard);
      session.emit({
        type: 'session.delegation.created',
        delegation: { id: `del-${n}`, type: 'delegation', target: mode },
      });
      // Filler in both modes, at once: it must not be taken for the answer.
      session.emit(audio);
      // Responses delegation answers by itself; client delegation waits for the commentary.
      if (mode === 'responses') {
        session.emit({ type: 'response.event', delegation_id: `del-${n}`, event: { type: 'response.created' } });
        setTimeout(() => session.emit(audio), 10);
      }
    };
    const h = await harness(['--questions=3', '--responses-model=test-model'], {
      onCreate: (session) => {
        script(session, answeredCall);
        for (const n of [1, 2, 3]) setTimeout(() => session.closed || delegate(session, n), 20 + n * 25);
      },
      onClientEvent: (session, sent) => {
        if (sent.type === 'session.commentary.append') session.emit(audio);
      },
    });
    try {
      // Questions come 25 ms apart here, so "still speaking" has to mean much less than half a second.
      await runDelegation(h.ctx, { ...FAST, questionMs: 300, audioMs: 300, speakingMs: 0 });
      const [client, responses] = h.fake.sessions;
      const sentSessions = h.fake.sessions.map((s) => s.created.session as { delegation: Record<string, unknown> });
      expect(sentSessions[0]?.delegation).toEqual({ type: 'client' });
      expect(sentSessions[1]?.delegation).toMatchObject({ type: 'responses', responses: { model: 'test-model' } });
      const appended = client?.received.filter((e) => e.type === 'session.commentary.append') ?? [];
      expect(appended.map((e) => e.delegation_id)).toEqual(['del-1', 'del-2', 'del-3']);
      expect(appended.map((e) => e.event_id)).toEqual(['del-1', 'del-2', 'del-3'].map(commentaryEventId));
      expect(responses?.received.filter((e) => e.type === 'session.commentary.append')).toHaveLength(0);
      const all = h.findings.map((f) => `${f.verdict} ${f.detail}`).join('\n');
      expect(
        all.match(/MEASURED question \d, target "client": \d+ ms from session\.delegation\.created/g),
      ).toHaveLength(3);
      expect(
        all.match(/MEASURED question \d, target "responses": \d+ ms from session\.delegation\.created/g),
      ).toHaveLength(3);
      // Both anchors are printed for every sample.
      expect(
        all.match(/\d+ ms to the first agent audio after session\.commentary\.appended \(the answer\)/g),
      ).toHaveLength(3);
      expect(all.match(/\d+ ms to the first agent audio after response\.event \(the answer\)/g)).toHaveLength(3);
      expect(all).toMatch(
        /MEASURED from session\.delegation\.created to the answer's first audio .*: median \d+ ms under client/,
      );
      expect(all).toMatch(/NOTE the documented session\.delegation\.created event carries only/);
      expect(h.fake.sessions.map((s) => s.hangups)).toEqual([1, 1]);
    } finally {
      await h.close();
    }
  });
});

describe('opening', () => {
  const row = 'A recorded opening on an outbound GPT-Live call within 1.5 s of "hello"';

  it('measures both latencies from scripted event times', () => {
    expect(
      openingLatencies([
        event('session.output_audio.delta', 50),
        event('transport.answered', 1_000),
        event('session.input_transcript.delta', 1_400),
        event('session.output_audio.delta', 2_100),
        event('session.output_audio.delta', 2_120),
      ]),
    ).toEqual({
      answeredToAudioMs: 1_100,
      helloToAudioMs: 700,
      openingAfterHelloMs: 700,
      helloStartMs: null,
      helloEndMs: null,
    });
    expect(
      openingLatencies([
        event('transport.answered', 1_000),
        event('session.output_audio.delta', 1_300),
        event('session.input_transcript.delta', 1_500, { start_ms: 380, end_ms: 460 }),
        event('session.output_audio.delta', 1_520),
      ]),
    ).toEqual({
      answeredToAudioMs: 300,
      helloToAudioMs: 20,
      openingAfterHelloMs: -200,
      helloStartMs: 380,
      helloEndMs: 460,
    });
    expect(openingLatencies([event('session.output_audio.delta', 50)]).answeredToAudioMs).toBeNull();
  });

  it('passes a prompt opening and reports what the fixture event got back', async () => {
    const h = await harness([], {
      onCreate: (session) => script(session, [...answeredCall, [25, heard], [35, audio], [40, audio]]),
    });
    try {
      await runOpening(h.ctx, { ...FAST, audioMs: 300, helloMs: 300, probeMs: 300 });
      expect(details(h.findings, 'PASS', row).join('\n')).toMatch(
        /\d+ ms from transport\.answered to the agent's first audio; \d+ ms from the hello's first transcript/,
      );
      // The figure flatters the agent, and the finding says so and gives the transcript's own times.
      expect(details(h.findings, 'PASS', row).join('\n')).toMatch(
        /timed from the arrival of its first transcript, which lags the speech.*start_ms 0, end_ms 400/,
      );
      expect(details(h.findings, 'MEASURED', row).join()).toMatch(/error event: code unknown_event_type/);
      const session = h.fake.sessions[0];
      expect(session?.received[0]).toMatchObject({ type: 'session.output_audio.fixture.play' });
      expect(JSON.stringify(session?.created)).toContain('This call is recorded. Am I speaking with Alex?');
      expect(session?.hangups).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('does not claim the fixture event was sent when the callee hung up first', async () => {
    const h = await harness([], {
      onCreate: (session) => {
        script(session, [...answeredCall, [20, audio]]);
        // The callee listens to the opening and hangs up without a word.
        setTimeout(() => session.end('remote_hangup'), 40);
      },
    });
    try {
      await runOpening(h.ctx, { ...FAST, audioMs: 200, helloMs: 200, probeMs: 200 });
      const all = h.findings.map((f) => `${f.verdict} ${f.detail}`).join('\n');
      expect(all).toMatch(/NOTE \{"type":"session\.output_audio\.fixture\.play"\} was not sent: the call had ended/);
      expect(all).not.toMatch(/MEASURED sent \{/);
      expect(all).not.toMatch(/no error event came back/);
      expect(h.fake.sessions[0]?.received.filter((e) => e.type === 'session.output_audio.fixture.play')).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('fails when the agent never speaks', async () => {
    const h = await harness([], { onCreate: (session) => script(session, answeredCall) });
    try {
      await runOpening(h.ctx, { ...FAST, audioMs: 30, helloMs: 30, probeMs: 30 });
      expect(details(h.findings, 'FAIL', row).join()).toMatch(/sent no audio/);
    } finally {
      await h.close();
    }
  });
});

describe('webhook-by-api', () => {
  it('sends only GETs and reports each answer', async () => {
    const h = await harness([], {});
    try {
      await runWebhookByApi(h.ctx);
      expect(h.fake.requests).toEqual([
        'GET /webhooks',
        'GET /webhook_endpoints',
        'GET /organization/projects/proj_phase0fake/webhooks',
      ]);
      expect(
        details(h.findings, 'MEASURED')
          .join('\n')
          .match(/answered 404: not_found/g),
      ).toHaveLength(3);
      expect(details(h.findings, 'NOTE').join()).toMatch(/dashboard only/);
    } finally {
      await h.close();
    }
  });
});

describe('soak', () => {
  it('counts the requests of three fast intervals', async () => {
    const h = await harness(
      ['--minutes=3', '--interval-seconds=60'],
      { get: (path) => (path === '/models' ? { status: 200, json: { data: [] } } : undefined) },
      { twilio: () => ({ status: 200, json: { status: 'active' } }) },
    );
    try {
      await runSoak(h.ctx, { intervalMs: 1 });
      expect(details(h.findings, 'PASS', 'Twilio and OpenAI REST calls').join()).toMatch(
        /^6 request\(s\) on .*, 0 failed/,
      );
      expect(details(h.findings, 'PASS', 'a 24-hour runner soak for memory growth').join()).toMatch(/over 3 interval/);
      expect(h.fake.requests).toEqual(['GET /models', 'GET /models', 'GET /models']);
      expect(h.twilioCalls).toHaveLength(3);
      expect(h.twilioCalls[0]).toMatch(/^GET https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/AC0+1\.json$/);
    } finally {
      await h.close();
    }
  });

  it('fails when a request fails', async () => {
    const h = await harness(['--minutes=1'], {}, { twilio: () => ({ status: 200, json: {} }) });
    try {
      await runSoak(h.ctx, { intervalMs: 1 });
      expect(details(h.findings, 'FAIL', 'Twilio and OpenAI REST calls').join()).toMatch(
        /OpenAI GET \/models answered 404/,
      );
    } finally {
      await h.close();
    }
  });
});
