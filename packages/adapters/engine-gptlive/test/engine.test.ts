// What the contract suite doesn't cover: how plans, webhooks and sideband messages are read and
// written for GPT-Live, and the readings in QUESTIONS.md.

import { type IncomingCall, inboundNotice, VoiceEventSchema } from '@devresponse/voice-contracts';
import { contractSessionPlan } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { GPT_LIVE_CAPABILITIES } from '../src/engine.ts';
import { isQuotaError } from '../src/http.ts';
import { sessionConfig, trimSlashes } from '../src/session.ts';
import {
  type HeaderWebSocket,
  newSidebandState,
  pcm16Rms,
  RecentIds,
  sidebandFailureKind,
  toVoiceEvents,
} from '../src/sideband.ts';
import { asE164, checkSignature, readIncoming, sipUser, webhookSignature } from '../src/webhook.ts';
import { pcm16AtRms } from './fake-openai.ts';
import { madeUp, madeUpWebhookSecret, ORG, setup } from './setup.ts';

const MODELS = { live: 'gpt-live-1.1', responses: 'gpt-6-luna' };
const CALLER = '+15145550142';
const ORG_NUMBER = '+15145550100';

async function answeredCall(s: Awaited<ReturnType<typeof setup>>): Promise<IncomingCall> {
  const engine = s.factory(undefined);
  const { routeToken } = s.defaultCredential;
  const signed = await s.vendor.signedIncomingCall({ routeToken, from: CALLER, to: ORG_NUMBER });
  const hook = await engine.verifyWebhook(signed.request, routeToken);
  const call = engine.parseIncoming(hook ?? (null as never));
  if (call === null) throw new Error('no call');
  const answered = await engine.answer(call, contractSessionPlan());
  if (!answered.ok) throw new Error(answered.detail);
  return call;
}

describe('the session GPT-Live is given (10.2)', () => {
  it("is the design's session: live model, instructions, the opening as input, voice, store and Responses delegation over MCP", () => {
    const plan = contractSessionPlan();
    const session = sessionConfig(plan, MODELS);
    expect(session).toMatchObject({
      type: 'live',
      model: 'gpt-live-1.1',
      audio: { output: { voice: plan.voice } },
      store: false,
      delegation: {
        type: 'responses',
        responses: {
          model: 'gpt-6-luna',
          tools: [
            {
              type: 'mcp',
              server_label: 'devresponse',
              server_url: `${plan.tools.edgeUrl}/mcp`,
              authorization: plan.tools.callToken,
              allowed_tools: plan.tools.allowedTools,
              require_approval: 'never',
            },
          ],
        },
      },
    });
    const notice = plan.greeting.notice ?? '';
    expect(session.input).toEqual([
      {
        role: 'developer',
        content: [
          { type: 'input_text', text: `Start the conversation now: say exactly "${notice} ${plan.greeting.text}"` },
        ],
      },
    ]);
  });

  it("puts the notice in the instructions too, after the plan's own, so the model holds it if the caller speaks first (IN-1; Q2)", () => {
    const plan = contractSessionPlan({
      language: 'fr-CA',
      greeting: { notice: inboundNotice('Clinique Test', 'fr-CA'), text: 'Bonjour!', fixtureUrl: null },
    });
    const instructions = String(sessionConfig(plan, MODELS).instructions);
    expect(instructions.startsWith(plan.instructions)).toBe(true);
    expect(instructions).toContain(`say exactly: "${inboundNotice('Clinique Test', 'fr-CA')}"`);
  });

  it('says the greeting text even when the plan has a clip, and adds no notice rule on an outbound call (Q3)', () => {
    const inbound = contractSessionPlan({
      greeting: { ...contractSessionPlan().greeting, fixtureUrl: 'https://edge.example.test/clip.wav' },
    });
    expect(JSON.stringify(sessionConfig(inbound, MODELS).input)).toContain(inbound.greeting.text);
    const outbound = contractSessionPlan({ direction: 'outbound' });
    const session = sessionConfig(outbound, MODELS);
    expect(session.instructions).toBe(outbound.instructions);
    expect(JSON.stringify(session.input)).toContain(`say exactly \\"${outbound.greeting.text}\\"`);
  });

  it("asks for client delegation when the plan does, and keeps the plan's store setting", () => {
    const session = sessionConfig(
      contractSessionPlan({ delegation: 'client', vendorStoresConversation: true }),
      MODELS,
    );
    expect(session.delegation).toEqual({ type: 'client' });
    expect(session.store).toBe(true);
  });

  it('trims trailing slashes from the edge URL', () => {
    expect(trimSlashes('https://edge.example.test///')).toBe('https://edge.example.test');
    const plan = contractSessionPlan({
      tools: { ...contractSessionPlan().tools, edgeUrl: 'https://edge.example.test/' },
    });
    expect(JSON.stringify(sessionConfig(plan, MODELS))).toContain('"server_url":"https://edge.example.test/mcp"');
  });
});

describe('webhooks (10.1)', () => {
  const secret = madeUpWebhookSecret('unit');
  const body = new TextEncoder().encode('{"type":"live.transport.incoming"}');
  const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
  const timestamp = String(nowMs / 1000);

  it('checks a Standard Webhooks signature among several, and refuses a wrong one, a missing header or an empty secret', () => {
    const good = webhookSignature(secret, 'wh_1', timestamp, body);
    const headers = { 'webhook-id': 'wh_1', 'webhook-timestamp': timestamp, 'webhook-signature': `v1,AAAA ${good}` };
    expect(checkSignature({ secret, headers, body, nowMs })).toEqual({ id: 'wh_1', signedAt: new Date(nowMs) });
    expect(checkSignature({ secret: madeUpWebhookSecret('other'), headers, body, nowMs })).toBeNull();
    expect(checkSignature({ secret: '', headers, body, nowMs })).toBeNull();
    const { 'webhook-id': _id, ...noId } = headers;
    expect(checkSignature({ secret, headers: noId, body, nowMs })).toBeNull();
    expect(
      checkSignature({ secret, headers: { ...headers, 'webhook-timestamp': `${timestamp}.5` }, body, nowMs }),
    ).toBeNull();
  });

  it('reads the caller and the dialled number from the SIP headers, in any spelling OpenAI lists them', () => {
    expect(sipUser('"Jane" <sip:+15145550142@203.0.113.1>;tag=abc')).toBe('+15145550142');
    expect(sipUser('<sips:anonymous@anonymous.invalid>')).toBe('anonymous');
    expect(sipUser('tel:+15145550100')).toBe('+15145550100');
    expect(sipUser('sip:%2B15145550100@host')).toBe('+15145550100');
    expect(sipUser('not an address')).toBeNull();
    expect(asE164('+1 (514) 555-0100')).toBe('+15145550100');
    expect(asE164('15145550100')).toBeNull();
  });

  it('reads the deprecated live.call.incoming too, keeps a caller that is not a number as received, and leaves to null when To is the project', async () => {
    const s = await setup();
    try {
      const credential = s.defaultCredential;
      const at = new Date(nowMs);
      const payload = (type: string, headers: Array<{ name: string; value: string }>) => ({
        type,
        data: { type: 'sip', session_id: 'sess_unit', sip_headers: headers },
      });
      const call = readIncoming(
        payload('live.call.incoming', [
          { name: 'FROM', value: '<sip:Restricted@carrier.example.test>' },
          { name: 'To', value: '<sip:proj_unit@sip.api.openai.com>' },
          { name: 'x-dr-task', value: '' },
        ]),
        credential,
        at,
      );
      expect(call).toMatchObject({ engineCallId: 'sess_unit', from: 'Restricted', to: null, taskId: null });
      expect(call?.sipHeaders).toEqual({
        from: '<sip:Restricted@carrier.example.test>',
        to: '<sip:proj_unit@sip.api.openai.com>',
        'x-dr-task': '',
      });
      expect(readIncoming(payload('batch.completed', []), credential, at)).toBeNull();
      expect(readIncoming({ type: 'live.transport.incoming', data: {} }, credential, at)).toBeNull();
      // A task header makes `to` null whatever the To holds (9.2 step 2).
      const bridge = readIncoming(
        payload('live.transport.incoming', [
          { name: 'To', value: `<sip:${ORG_NUMBER}@sip.api.openai.com>` },
          { name: 'X-DR-Task', value: 'task_unit' },
        ]),
        credential,
        at,
      );
      expect(bridge).toMatchObject({ to: null, taskId: 'task_unit', from: 'anonymous' });
    } finally {
      await s.stop();
    }
  });
});

describe('the sideband mapping (10.2; QUESTIONS.md Q5 to Q8)', () => {
  it('gives every mapped message a VoiceEvent that parses, and a reason for every other one', () => {
    const state = newSidebandState();
    const messages = [
      { type: 'session.started' },
      { type: 'transport.ringing' },
      { type: 'transport.answered' },
      { type: 'session.input_transcript.delta', delta: 'Hi' },
      { type: 'session.output_transcript.delta', delta: 'Hello' },
      { type: 'session.input_audio.append', audio: pcm16AtRms(0.25) },
      { type: 'session.output_audio.delta', delta: pcm16AtRms(0.5), start_ms: 0, end_ms: 10 },
      { type: 'transport.dtmf.received', digit: '#' },
      { type: 'session.usage.updated', usage: { seconds: 41.2 } },
      { type: 'session.closed', reason: 'hangup' },
      { type: 'session.instructions.appended', client_event_id: 'x' },
      { type: 'session.delegation.created', delegation: { id: 'd1', target: 'responses' } },
      { type: 'transport.dtmf.received' },
      { nope: true },
    ];
    const results = messages.map((message) => toVoiceEvents(message, state));
    const events = results.flatMap((result) => result.events);
    expect(events.map((event) => event.type)).toEqual([
      'started',
      'ringing',
      'answered',
      'said',
      'said',
      'audio-level',
      'audio-level',
      'key',
      'usage',
      'ended',
    ]);
    for (const event of events) {
      const parsed = VoiceEventSchema.safeParse({ ...event, id: 'e', at: 1 });
      expect(parsed.success ? null : parsed.error.message).toBeNull();
    }
    expect(events.find((event) => event.type === 'usage')).toEqual({ type: 'usage', billedSeconds: 42 });
    const levels = events.flatMap((event) => (event.type === 'audio-level' ? [Math.round(event.rms * 100)] : []));
    expect(levels).toEqual([25, 50]);
    const ignored = results.slice(10).map((result) => result.ignored);
    expect(ignored.every((reason) => typeof reason === 'string' && reason.length > 0)).toBe(true);
  });

  it('gives a failure the phase of its leg, and starts a new leg after it, such as a transfer that rings after the answer (Q6)', () => {
    const state = newSidebandState();
    const failed = (code: unknown) => toVoiceEvents({ type: 'transport.failed', error: { code } }, state).events[0];
    expect(failed('503')).toEqual({ type: 'failed', phase: 'pre_ring', sipCode: 503, code: '503' });
    toVoiceEvents({ type: 'transport.answered' }, state);
    toVoiceEvents({ type: 'transport.ringing' }, state);
    expect(failed(486)).toEqual({ type: 'failed', phase: 'ringing', sipCode: 486, code: '486' });
    expect(failed('call_rejected')).toEqual({
      type: 'failed',
      phase: 'pre_ring',
      sipCode: null,
      code: 'call_rejected',
    });
    expect(failed(undefined)).toEqual({ type: 'failed', phase: 'pre_ring', sipCode: null });
  });

  it('makes a client-delegation question of what the caller said since the agent last spoke (Q7)', () => {
    const state = newSidebandState();
    toVoiceEvents({ type: 'session.input_transcript.delta', delta: 'Do you ' }, state);
    toVoiceEvents({ type: 'session.output_transcript.delta', delta: 'Mm-hm.' }, state);
    toVoiceEvents({ type: 'session.input_transcript.delta', delta: 'open on ' }, state);
    toVoiceEvents({ type: 'session.input_transcript.delta', delta: 'Saturday?' }, state);
    const created = { type: 'session.delegation.created', delegation: { id: 'del_1', target: 'client' } };
    expect(toVoiceEvents(created, state).events).toEqual([
      { type: 'question', delegationId: 'del_1', text: 'open on Saturday?' },
    ]);
    expect(toVoiceEvents({ ...created, delegation: { id: 'del_2', target: 'client' } }, state).events).toEqual([
      { type: 'question', delegationId: 'del_2', text: '' },
    ]);
  });

  it('reads keys from digit or digits, one event per key, and ignores anything that is not a key (Q8)', () => {
    const state = newSidebandState();
    expect(toVoiceEvents({ type: 'transport.dtmf.received', digits: '12*' }, state).events).toEqual([
      { type: 'key', key: '1' },
      { type: 'key', key: '2' },
      { type: 'key', key: '*' },
    ]);
    expect(toVoiceEvents({ type: 'transport.dtmf.received', digit: 7 }, state).events).toEqual([
      { type: 'key', key: '7' },
    ]);
    expect(toVoiceEvents({ type: 'transport.dtmf.received', digit: 'x' }, state).ignored).not.toBeNull();
    expect(pcm16Rms('')).toBeNull();
  });

  it('reads a sideband error by its code or type, quota first (Q5)', () => {
    expect(sidebandFailureKind({ code: 'insufficient_quota' })).toBe('quota');
    expect(sidebandFailureKind({ type: 'rate_limit_error' })).toBe('rate_limited');
    expect(sidebandFailureKind({ code: 'invalid_api_key' })).toBe('auth');
    expect(sidebandFailureKind({ type: 'server_error' })).toBe('unavailable');
    expect(sidebandFailureKind({ code: 'timeout', type: 'server_error' })).toBe('timeout');
    expect(sidebandFailureKind({ code: 'session_not_found' })).toBe('not_found');
    expect(sidebandFailureKind({ code: 'something_else' })).toBe('invalid_request');
    expect(isQuotaError(429, { error: { message: 'You exceeded your current quota.' } })).toBe(true);
  });
});

describe('the live session (10.2, 9.3)', () => {
  it('keeps only the most recent event IDs, so a repeat after more than the limit is delivered again (Q19)', () => {
    const ids = new RecentIds(3);
    expect(ids.add('a')).toBe(true);
    expect(ids.add('a')).toBe(false);
    for (const id of ['b', 'c', 'd']) expect(ids.add(id)).toBe(true);
    expect(ids.size).toBe(3);
    expect(ids.add('a')).toBe(true);
    expect(ids.add('d')).toBe(false);
    const many = new RecentIds();
    for (let i = 0; i < 10_000; i++) many.add(`event_${i}`);
    expect(many.size).toBe(1024);
    expect(many.add('event_0')).toBe(true);
    expect(many.add('event_9999')).toBe(false);
  });

  it('drops a message whose event_id it has delivered on the same socket', async () => {
    const s = await setup();
    try {
      const call = await answeredCall(s);
      const engine = s.factory(undefined);
      const received: string[] = [];
      const session = await engine.follow(call.engineCallId, (event) => received.push(event.id));
      const message = { type: 'session.input_transcript.delta', delta: 'Hello', event_id: 'event_replayed' };
      s.vendor.send(call.engineCallId, message);
      s.vendor.send(call.engineCallId, message);
      s.vendor.send(call.engineCallId, { type: 'session.output_transcript.delta', delta: 'Hi' });
      for (let i = 0; i < 100 && received.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(received.length).toBe(2);
      expect(received[0]).toBe('event_replayed');
      await session.detach();
    } finally {
      await s.stop();
    }
  });

  it('reports a failed handshake as unavailable when the address takes the key over HTTPS, and by the answer otherwise (Q1)', async () => {
    // A socket whose handshake fails for a reason the WebSocket API doesn't give, such as a dropped connection.
    class FailingSocket extends EventTarget {
      binaryType = 'blob';
      readyState = 0;
      constructor(_url: string, _init: { headers: Record<string, string> }) {
        super();
        setTimeout(() => {
          this.dispatchEvent(new Event('error'));
          this.dispatchEvent(new Event('close'));
        }, 0);
      }
      close(): void {}
      send(): void {}
    }
    const s = await setup({ webSocket: FailingSocket as unknown as HeaderWebSocket });
    try {
      const call = await answeredCall(s);
      const follow = () =>
        s
          .factory(undefined)
          .follow(call.engineCallId, () => {})
          .then(
            () => null,
            (thrown: unknown) => thrown,
          );
      // The address answers 426 to a plain HTTPS request: the key and the session are fine.
      expect(await follow()).toMatchObject({ name: 'VendorError', kind: 'unavailable' });
      s.vendor.failNext('follow', 'quota');
      expect(await follow()).toMatchObject({ name: 'VendorError', kind: 'quota', status: 429 });
    } finally {
      await s.stop();
    }
  });

  it('rejects a command on a closed session with unavailable, without sending it', async () => {
    const s = await setup();
    try {
      const call = await answeredCall(s);
      const session = await s.factory(undefined).follow(call.engineCallId, () => {});
      await session.detach();
      await expect(session.instruct('Too late.')).rejects.toMatchObject({ kind: 'unavailable' });
      expect(s.vendor.sessionInputs(call.engineCallId)).toEqual([]);
    } finally {
      await s.stop();
    }
  });
});

describe('keys and errors (7.5)', () => {
  it('never puts a key in an error message', async () => {
    const s = await setup();
    try {
      const org = s.org();
      s.vendor.refuse(org);
      const error = await s
        .factory({ orgId: ORG })
        .check(org)
        .then(
          () => null,
          (thrown: unknown) => thrown as Error,
        );
      expect(error).toMatchObject({ kind: 'auth', status: 401 });
      expect(String(error?.message)).not.toContain(org.apiKey.reveal());
      expect(String(error?.message)).not.toContain(madeUp('org-key'));
    } finally {
      await s.stop();
    }
  });

  it('declares every capability, with 24 kHz mono WAV clips (contracts Q100)', () => {
    expect(GPT_LIVE_CAPABILITIES).toEqual({
      outboundSip: true,
      fixtures: true,
      fixtureFormat: { contentType: 'audio/wav', sampleRateHz: 24_000, channels: 1 },
      keypadEvents: true,
      sideband: true,
      clientDelegation: true,
    });
  });
});
