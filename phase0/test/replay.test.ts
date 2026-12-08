// The promise of the brief: a recording made by the recorder replays into the contracts' fakes.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Secret, type VoiceEvent, VoiceEventSchema } from '@devresponse/voice-contracts';
import { FakeVoiceEngine } from '@devresponse/voice-contracts/fakes';
import { contractSessionPlan } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { type FixtureInput, FixtureWriter, readFixture, TRAFFIC_FILE, toRawRequest } from '../src/fixture.ts';
import { Redactor } from '../src/redact.ts';
import { type ReplayEvent, sidebandEvents, toVoiceEvents } from '../src/replay.ts';

const SESSION = 'live_replay00001';
const OTHER = 'live_replay00002';
const AUDIO = Buffer.alloc(300, 5).toString('base64');

function sideband(
  message: Record<string, unknown>,
  session = SESSION,
  channel = 'main',
  direction: 'in' | 'out' = 'in',
): FixtureInput {
  return { kind: 'sideband', vendor: 'openai', session, channel, direction, message };
}

/** An answered Out-A call with client delegation, as the vendor's documentation shapes its events. */
const ANSWERED_CALL: FixtureInput[] = [
  { kind: 'channel', vendor: 'openai', session: SESSION, channel: 'main', event: 'open' },
  sideband({ type: 'session.started', event_id: 'evt_0001aaaa' }),
  sideband({ type: 'transport.ringing', event_id: 'evt_0002aaaa' }),
  sideband({ type: 'transport.answered', event_id: 'evt_0003aaaa' }),
  sideband({ type: 'session.input_audio.append', audio: AUDIO }),
  sideband({
    type: 'session.input_transcript.delta',
    event_id: 'evt_0004aaaa',
    delta: 'Hello?',
    start_ms: 900,
    end_ms: 1300,
  }),
  sideband({ type: 'session.output_audio.delta', delta: AUDIO, start_ms: 1500, end_ms: 1520 }),
  sideband({
    type: 'session.output_transcript.delta',
    event_id: 'evt_0005aaaa',
    delta: 'Hi, this is a test.',
    start_ms: 1500,
    end_ms: 2600,
  }),
  sideband(
    { type: 'session.instructions.append', event_id: 'p0_main_1', delegation_id: null, content: 'Ask about hours.' },
    SESSION,
    'main',
    'out',
  ),
  sideband({ type: 'session.instructions.appended', event_id: 'evt_0006aaaa', client_event_id: 'p0_main_1' }),
  sideband({
    type: 'session.delegation.created',
    event_id: 'evt_0007aaaa',
    offset_ms: 4100,
    delegation: { id: 'dlg_replay1', type: 'delegation', target: 'client' },
  }),
  sideband({
    type: 'session.delegation.created',
    event_id: 'evt_0008aaaa',
    offset_ms: 5100,
    delegation: { id: 'dlg_replay2', type: 'delegation', target: 'responses' },
  }),
  sideband({
    type: 'response.event',
    event_id: 'evt_0009aaaa',
    delegation_id: 'dlg_replay2',
    event: { type: 'response.completed' },
  }),
  sideband({ type: 'transport.dtmf.received', event_id: 'evt_0010aaaa' }),
  sideband({
    type: 'session.usage.updated',
    event_id: 'evt_0011aaaa',
    usage: { seconds: 6.2 },
    context_window: { usage_ratio: 0.02 },
  }),
  // A second runner attaches: the vendor replays the last 3 seconds to it.
  { kind: 'channel', vendor: 'openai', session: SESSION, channel: 'runner-b', event: 'open' },
  sideband(
    {
      type: 'session.delegation.created',
      event_id: 'evt_0007aaaa',
      offset_ms: 4100,
      delegation: { id: 'dlg_replay1', type: 'delegation', target: 'client' },
    },
    SESSION,
    'runner-b',
  ),
  sideband(
    {
      type: 'session.usage.updated',
      event_id: 'evt_0011aaaa',
      usage: { seconds: 6.2 },
      context_window: { usage_ratio: 0.02 },
    },
    SESSION,
    'runner-b',
  ),
  // Another call's sideband, recorded in the same run.
  sideband({ type: 'transport.ringing', event_id: 'evt_0002aaaa' }, OTHER),
  sideband({ type: 'transport.failed', event_id: 'evt_0003bbbb', error: { code: 486, message: 'Busy Here' } }, OTHER),
  sideband(
    { type: 'session.closed', event_id: 'evt_0004bbbb', reason: 'connection_lost', usage: { seconds: 0 } },
    OTHER,
  ),
  sideband(
    { type: 'session.closed', event_id: 'evt_0012aaaa', reason: 'remote_hangup', usage: { seconds: 7.9 } },
    SESSION,
    'runner-b',
  ),
  { kind: 'channel', vendor: 'openai', session: SESSION, channel: 'runner-b', event: 'close', detail: '1000' },
  { kind: 'note', text: 'the callee hung up' },
];

function record(inputs: FixtureInput[], keepTranscripts: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-replay-'));
  const redactor = new Redactor({ keepTranscripts, publicOrigin: 'https://replay-tunnel.example.net' });
  const writer = new FixtureWriter(dir, redactor);
  for (const input of inputs) writer.write(input);
  // The recording names sessions by their redacted IDs.
  return {
    records: readFixture(join(dir, TRAFFIC_FILE)),
    session: redactor.text(SESSION),
    other: redactor.text(OTHER),
  };
}

/** A fake Out-A call that is up, with a follower collecting its events. */
async function followedCall() {
  const engine = new FakeVoiceEngine();
  if (engine.placeCall === undefined) throw new Error('the gpt-live fake places calls');
  const { engineCallId } = await engine.placeCall({
    to: '+14155550100',
    from: '+14155550101',
    trunk: {
      carrier: 'twilio',
      uri: 'sip:p0-test.pstn.twilio.com',
      auth: { username: 'p0user', password: new Secret('not-a-real-password') },
    },
    plan: contractSessionPlan({ direction: 'outbound', delegation: 'client' }),
  });
  const received: VoiceEvent[] = [];
  await engine.follow(engineCallId, (event) => received.push(event));
  return { engine, engineCallId, received };
}

function withoutStamp(event: VoiceEvent): ReplayEvent {
  const { id: _id, at: _at, ...rest } = event;
  return rest as ReplayEvent;
}

describe('sidebandEvents', () => {
  it('gives the messages the vendor sent, oldest first, without the replayed repeats', () => {
    const { records } = record(ANSWERED_CALL, true);
    const all = sidebandEvents(records) as Array<Record<string, unknown>>;
    // 20 sideband records: one is ours ("out"), two are the replay to the second attachment.
    expect(records.filter((r) => r.kind === 'sideband')).toHaveLength(20);
    expect(all).toHaveLength(17);
    expect(all.some((m) => m.type === 'session.instructions.append')).toBe(false);
    expect(all.filter((m) => m.type === 'session.delegation.created')).toHaveLength(2);
    expect(all.filter((m) => String(m.type).includes('audio'))).toHaveLength(2);
  });

  it('gives one session only when asked, and keeps an event ID two sessions share', () => {
    const { records, session, other } = record(ANSWERED_CALL, true);
    const mine = sidebandEvents(records, session) as Array<Record<string, unknown>>;
    const theirs = sidebandEvents(records, other) as Array<Record<string, unknown>>;
    expect(mine).toHaveLength(14);
    expect(theirs.map((m) => m.type)).toEqual(['transport.ringing', 'transport.failed', 'session.closed']);
    expect(sidebandEvents(records, 'live_unknown')).toEqual([]);
    expect(sidebandEvents([])).toEqual([]);
  });
});

describe('toVoiceEvents', () => {
  it('maps the documented events of an answered call and names everything it skipped', () => {
    const { records, session } = record(ANSWERED_CALL, true);
    const { events, skipped } = toVoiceEvents(sidebandEvents(records, session));
    expect(events).toStrictEqual([
      { type: 'started' },
      { type: 'ringing' },
      { type: 'answered' },
      { type: 'said', who: 'caller', text: 'Hello?', final: false },
      { type: 'said', who: 'agent', text: 'Hi, this is a test.', final: false },
      { type: 'question', delegationId: 'dlg_replay1', text: '' },
      { type: 'usage', billedSeconds: 7 },
      { type: 'ended', reason: 'remote_hangup' },
    ]);
    expect(skipped).toEqual([
      'session.input_audio.append',
      'session.output_audio.delta',
      'session.instructions.appended',
      'session.delegation.created',
      'response.event',
      'transport.dtmf.received',
    ]);
    // Nothing is dropped silently: every message is either mapped or named.
    expect(events.length + skipped.length).toBe(sidebandEvents(records, session).length);
  });

  it('maps a masked recording too: the text is masked, the events are the same', () => {
    const { records, session } = record(ANSWERED_CALL, false);
    const { events } = toVoiceEvents(sidebandEvents(records, session));
    expect(events.map((e) => e.type)).toEqual([
      'started',
      'ringing',
      'answered',
      'said',
      'said',
      'question',
      'usage',
      'ended',
    ]);
    expect(events[3]).toEqual({ type: 'said', who: 'caller', text: 'xxxxx?', final: false });
  });

  it('gives a failure the phase the call had reached', () => {
    const failed = (code: unknown) => ({ type: 'transport.failed', error: { code, message: 'x' } });
    expect(toVoiceEvents([failed(503)]).events).toEqual([
      { type: 'failed', phase: 'pre_ring', sipCode: 503, code: '503' },
    ]);
    expect(toVoiceEvents([{ type: 'session.started' }, failed(404)]).events[1]).toMatchObject({ phase: 'pre_ring' });
    expect(toVoiceEvents([{ type: 'transport.ringing' }, failed(486)]).events[1]).toEqual({
      type: 'failed',
      phase: 'ringing',
      sipCode: 486,
      code: '486',
    });
    expect(
      toVoiceEvents([{ type: 'transport.ringing' }, { type: 'transport.answered' }, failed(500)]).events[2],
    ).toMatchObject({ phase: 'after_answer' });
    // Ringing again after the answer (a transfer leg) does not take the call back before its answer.
    expect(
      toVoiceEvents([{ type: 'transport.answered' }, { type: 'transport.ringing' }, failed(480)]).events[2],
    ).toMatchObject({ phase: 'after_answer' });
  });

  it('reads a SIP status from error.code only when it is one', () => {
    const sip = (code: unknown) => {
      const [event] = toVoiceEvents([{ type: 'transport.failed', error: { code } }]).events;
      return event?.type === 'failed' ? [event.sipCode, event.code] : 'not failed';
    };
    expect(sip(300)).toEqual([300, '300']);
    expect(sip(699)).toEqual([699, '699']);
    expect(sip('603')).toEqual([603, '603']);
    expect(sip(299)).toEqual([null, '299']);
    expect(sip(700)).toEqual([null, '700']);
    expect(sip(486.5)).toEqual([null, '486.5']);
    expect(sip('486 Busy Here')).toEqual([null, '486 Busy Here']);
    expect(sip('0486')).toEqual([null, '0486']);
    expect(sip('4e2')).toEqual([null, '4e2']);
    expect(sip('trunk_auth_failed')).toEqual([null, 'trunk_auth_failed']);
    expect(sip('')).toEqual([null, '']);
    expect(sip(null)).toEqual([null, undefined]);
    expect(sip(undefined)).toEqual([null, undefined]);
    expect(sip({ nested: 486 })).toEqual([null, undefined]);
    expect(toVoiceEvents([{ type: 'transport.failed' }]).events).toEqual([
      { type: 'failed', phase: 'pre_ring', sipCode: null },
    ]);
  });

  it('rounds usage up to whole seconds', () => {
    const usage = (seconds: unknown) => toVoiceEvents([{ type: 'session.usage.updated', usage: { seconds } }]);
    expect(usage(0).events).toEqual([{ type: 'usage', billedSeconds: 0 }]);
    expect(usage(0.01).events).toEqual([{ type: 'usage', billedSeconds: 1 }]);
    expect(usage(59.999).events).toEqual([{ type: 'usage', billedSeconds: 60 }]);
    expect(usage(60).events).toEqual([{ type: 'usage', billedSeconds: 60 }]);
    for (const bad of [-1, '12', null, undefined, Number.NaN]) {
      expect(usage(bad)).toEqual({ events: [], skipped: ['session.usage.updated'] });
    }
  });

  it('skips, by name, anything it cannot map without guessing', () => {
    const { events, skipped } = toVoiceEvents([
      null,
      'text',
      42,
      [],
      {},
      { type: 7 },
      { type: 'session.input_transcript.delta' },
      { type: 'session.output_transcript.delta', delta: 5 },
      { type: 'session.delegation.created', delegation: { target: 'client' } },
      { type: 'session.delegation.created', delegation: { id: '', target: 'client' } },
      { type: 'session.delegation.created' },
      { type: 'session.closed' },
      { type: 'error', error: { type: 'invalid_request_error', code: 'x', message: 'y' } },
      { type: 'live.transport.incoming' },
      { type: 'SESSION.STARTED' },
    ]);
    expect(events).toEqual([]);
    expect(skipped).toEqual([
      '(no type)',
      '(no type)',
      '(no type)',
      '(no type)',
      '(no type)',
      '(no type)',
      'session.input_transcript.delta',
      'session.output_transcript.delta',
      'session.delegation.created',
      'session.delegation.created',
      'session.delegation.created',
      'session.closed',
      'error',
      'live.transport.incoming',
      'SESSION.STARTED',
    ]);
  });

  it('gives only events the contracts accept once stamped', () => {
    const { records, session, other } = record(ANSWERED_CALL, true);
    for (const id of [session, other]) {
      for (const event of toVoiceEvents(sidebandEvents(records, id)).events) {
        expect(VoiceEventSchema.safeParse({ ...event, id: 'x', at: 0 }).success).toBe(true);
      }
    }
  });
});

describe('replaying a recording into FakeVoiceEngine', () => {
  it('replays an answered call: the fake accepts every event and the follower gets them in order', async () => {
    const { records, session } = record(ANSWERED_CALL, true);
    const { events } = toVoiceEvents(sidebandEvents(records, session));
    const { engine, engineCallId, received } = await followedCall();
    // emit throws on an event that is not a VoiceEvent, or on a call that is over.
    const emitted = events.map((event) => engine.emit(engineCallId, event));
    expect(emitted).toHaveLength(8);
    expect(received.map(withoutStamp)).toStrictEqual(events);
    expect(received).toStrictEqual(emitted);
    expect(new Set(received.map((event) => event.id)).size).toBe(received.length);
    // The recorded `ended` ended the fake call, as it ended the real one.
    expect(() => engine.emit(engineCallId, { type: 'ringing' })).toThrow();
  });

  it('replays a call that failed while ringing', async () => {
    const { records, other } = record(ANSWERED_CALL, false);
    const { events, skipped } = toVoiceEvents(sidebandEvents(records, other));
    expect(skipped).toEqual([]);
    const { engine, engineCallId, received } = await followedCall();
    for (const event of events) engine.emit(engineCallId, event);
    expect(received.map(withoutStamp)).toStrictEqual([
      { type: 'ringing' },
      { type: 'failed', phase: 'ringing', sipCode: 486, code: '486' },
      { type: 'ended', reason: 'connection_lost' },
    ]);
  });

  it("hands a recorded webhook to verifyWebhook as a RawRequest; it answers null, because the recording carries OpenAI's signature (redacted), not the fake's own scheme", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase0-replay-'));
    const origin = 'https://replay-tunnel.example.net';
    const writer = new FixtureWriter(dir, new Redactor({ publicOrigin: origin }));
    const body = JSON.stringify({
      object: 'event',
      id: 'evt_incoming0001',
      type: 'live.transport.incoming',
      created_at: 1_765_175_468,
      data: {
        type: 'sip',
        session_id: SESSION,
        sip_headers: [
          { name: 'From', value: '"+14165550188" <sip:+14165550188@example.pstn.twilio.com>' },
          { name: 'X-DR-Task', value: 'task_replay1' },
        ],
      },
    });
    writer.write({
      kind: 'webhook',
      vendor: 'openai',
      verified: true,
      request: {
        method: 'POST',
        url: `${origin}/hooks/openai`,
        headers: {
          'content-type': 'application/json',
          'webhook-id': 'msg_replay1',
          'webhook-timestamp': '1765175468',
          'webhook-signature': 'v1,c2lnbmF0dXJl',
        },
        body,
      },
      response: { status: 200, headers: {}, body: null },
    });
    const [hook] = readFixture(join(dir, TRAFFIC_FILE));
    if (hook?.kind !== 'webhook') throw new Error('kind');
    const raw = toRawRequest(hook);
    expect(raw.method).toBe('POST');
    expect(raw.headers['webhook-id']).toBe('msg_replay1');
    const parsed = JSON.parse(new TextDecoder().decode(raw.body));
    expect(parsed.type).toBe('live.transport.incoming');
    expect(parsed.data.sip_headers[1]).toEqual({ name: 'X-DR-Task', value: 'task_replay1' });
    const engine = new FakeVoiceEngine();
    expect(await engine.verifyWebhook(raw, 'rt_env_openai')).toBeNull();
    expect(await engine.verifyWebhook(raw, 'no-such-route-token')).toBeNull();
  });
});
