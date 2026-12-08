import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { type FixtureRecord, FixtureWriter, readFixture, TRAFFIC_FILE } from '../src/fixture.ts';
import type { Fetch } from '../src/http.ts';
import { LIVE_MODEL, LiveApi, OPENAI_REST, OPENAI_WS, openaiSipUri, speakFirst } from '../src/openai-live.ts';
import { REDACTED, Redactor } from '../src/redact.ts';
import { startWsServer, type WsServer, type WsServerOptions } from './support/ws-server.ts';

const API_KEY = 'sk-live-test-key-000000000001';
const TRUNK_PASSWORD = 'Live-Test-Trunk-Passw0rd';
const SESSION = 'live_test0001';
const AUDIO = Buffer.alloc(480, 9).toString('base64');

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

let servers: WsServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers = [];
});

async function setup(
  options: { answer?: (seen: Seen) => Response; ws?: WsServerOptions; keepTranscripts?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-live-'));
  const redactor = new Redactor({
    secrets: { OPENAI_API_KEY: API_KEY, P0_TRUNK_PASSWORD: TRUNK_PASSWORD },
    keepTranscripts: options.keepTranscripts ?? false,
  });
  const writer = new FixtureWriter(dir, redactor);
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Seen = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    seen.push(call);
    return (options.answer ?? (() => new Response(null, { status: 200 })))(call);
  }) as Fetch;
  const ws = await startWsServer(options.ws);
  servers.push(ws);
  const live = new LiveApi(writer, API_KEY, {
    restBase: 'https://rest.example.test/v1',
    wsBase: ws.wsBase,
    fetch: fetchImpl,
  });
  const file = join(dir, TRAFFIC_FILE);
  return { live, ws, seen, writer, file, raw: () => readFileSync(file, 'utf8'), records: () => readFixture(file) };
}

function sideband(records: FixtureRecord[], direction: 'in' | 'out'): Array<Record<string, unknown>> {
  return records.flatMap((r) =>
    r.kind === 'sideband' && r.direction === direction ? [r.message as Record<string, unknown>] : [],
  );
}

/** Lets the socket deliver what the server just sent. */
async function settle(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('the expected messages never arrived');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('constants and helpers', () => {
  it('names the documented hosts, model and SIP address', () => {
    expect(OPENAI_REST).toBe('https://api.openai.com/v1');
    expect(OPENAI_WS).toBe('wss://api.openai.com/v1');
    expect(LIVE_MODEL).toBe('gpt-live-1.1');
    expect(openaiSipUri('proj_abc123')).toBe('sip:proj_abc123@sip.api.openai.com;transport=tls');
  });

  it('builds the developer message that asks the model to speak first', () => {
    expect(speakFirst('Hello, this is a test call.')).toEqual([
      {
        role: 'developer',
        content: [
          { type: 'input_text', text: 'Start the conversation now: say exactly "Hello, this is a test call."' },
        ],
      },
    ]);
  });
});

describe('LiveApi over REST', () => {
  const trunk = {
    providerUrl: 'sips:p0-test.pstn.twilio.com:5061',
    username: 'p0user',
    password: TRUNK_PASSWORD,
    callerNumber: '+14155550101',
  };
  const session = { model: LIVE_MODEL, instructions: 'Be brief.', store: false, delegation: null };

  it("places a SIP call with exactly the documented body, and reads the session's ID", async () => {
    const t = await setup({
      answer: () => Response.json({ session: { id: SESSION }, transport: { type: 'sip' } }, { status: 201 }),
    });
    const placed = await t.live.placeSipCall(session, '+14155550100', trunk);
    expect(placed.sessionId).toBe(SESSION);
    expect(placed.response.status).toBe(201);
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]?.method).toBe('POST');
    expect(t.seen[0]?.url).toBe('https://rest.example.test/v1/live/sessions');
    expect(t.seen[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(t.seen[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(t.seen[0]?.body ?? '')).toStrictEqual({
      session: { model: 'gpt-live-1.1', instructions: 'Be brief.', store: false, delegation: null },
      transport: {
        type: 'sip',
        destination: '+14155550100',
        trunk: {
          provider_url: 'sips:p0-test.pstn.twilio.com:5061',
          auth: { type: 'digest', username: 'p0user', password: TRUNK_PASSWORD },
          caller_number: '+14155550101',
        },
      },
    });
  });

  it('never writes the API key or the trunk password', async () => {
    const t = await setup({ answer: () => Response.json({ session: { id: SESSION } }, { status: 201 }) });
    await t.live.placeSipCall(session, '+14155550100', trunk);
    const raw = t.raw();
    expect(raw).not.toContain(API_KEY);
    expect(raw).not.toContain(TRUNK_PASSWORD);
    expect(raw.toLowerCase()).not.toContain('bearer');
    const [record] = t.records();
    if (record?.kind !== 'rest') throw new Error('kind');
    expect(JSON.parse(record.request.body ?? '').transport.trunk.auth).toEqual({
      type: 'digest',
      username: 'p0user',
      password: REDACTED,
    });
  });

  it('places a call with one request only, whatever the answer: a retry would be a second call', async () => {
    for (const status of [400, 429, 500, 502, 504]) {
      const t = await setup({
        answer: () =>
          Response.json({ error: { code: 'transport_setup_failed', message: 'Trunk refused' } }, { status }),
      });
      const placed = await t.live.placeSipCall(session, '+14155550100', trunk);
      expect(placed.sessionId).toBeNull();
      expect(placed.response.status).toBe(status);
      expect(placed.response.ok).toBe(false);
      expect(t.seen).toHaveLength(1);
    }
  });

  it('places one request only when the network fails, and throws', async () => {
    const t = await setup({
      answer: () => {
        throw new TypeError('socket hang up');
      },
    });
    await expect(t.live.placeSipCall(session, '+14155550100', trunk)).rejects.toThrow('POST /v1/live/sessions failed');
    expect(t.seen).toHaveLength(1);
    const [record] = t.records();
    expect(record?.kind === 'rest' && record.response).toBeNull();
    expect(t.raw()).not.toContain(TRUNK_PASSWORD);
  });

  it('gives a null session ID for an answer in another shape', async () => {
    for (const body of ['{"session":{"id":42}}', '{"id":"live_top_level"}', '[]', 'not json', '']) {
      const t = await setup({ answer: () => new Response(body, { status: 201 }) });
      expect((await t.live.placeSipCall(session, '+14155550100', trunk)).sessionId).toBeNull();
    }
  });

  it('sends accept, reject, refer and hangup as documented', async () => {
    const t = await setup();
    await t.live.accept(SESSION, { model: LIVE_MODEL, instructions: 'Hi', store: false });
    await t.live.reject(SESSION, 486);
    await t.live.refer(SESSION, 'tel:+14155550102');
    await t.live.hangup(SESSION);
    const base = `https://rest.example.test/v1/live/sessions/${SESSION}`;
    expect(t.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `POST ${base}/accept`,
      `POST ${base}/reject`,
      `POST ${base}/refer`,
      `POST ${base}/hangup`,
    ]);
    expect(JSON.parse(t.seen[0]?.body ?? '')).toStrictEqual({
      session: { type: 'live', model: LIVE_MODEL, instructions: 'Hi', store: false },
    });
    expect(JSON.parse(t.seen[1]?.body ?? '')).toStrictEqual({ status_code: 486 });
    expect(JSON.parse(t.seen[2]?.body ?? '')).toStrictEqual({ target_uri: 'tel:+14155550102' });
    // Hangup has no body, so it says nothing about one.
    expect(t.seen[3]?.body).toBeUndefined();
    expect(t.seen[3]?.headers['content-type']).toBeUndefined();
    expect(t.seen.every((s) => s.headers.authorization === `Bearer ${API_KEY}`)).toBe(true);
  });

  it('keeps a session ID from changing the path', async () => {
    const t = await setup();
    await t.live.hangup('live_x/../../other?x=1#y');
    expect(new URL(t.seen[0]?.url ?? '').pathname).toBe(
      '/v1/live/sessions/live_x%2F..%2F..%2Fother%3Fx%3D1%23y/hangup',
    );
  });

  it('downloads the recording as bytes and records only its size', async () => {
    const wav = new Uint8Array(4096).fill(0x52);
    const t = await setup({
      answer: () => new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav' } }),
    });
    const content = await t.live.content(SESSION);
    expect(t.seen[0]).toMatchObject({
      method: 'GET',
      url: `https://rest.example.test/v1/live/sessions/${SESSION}/content`,
    });
    expect(content.bytes).toHaveLength(4096);
    const [record] = t.records();
    expect(record?.kind === 'rest' && record.response?.body).toBe('<binary:4096 bytes>');
  });
});

describe('Sideband', () => {
  it('attaches to the session with the Bearer key, and records that the channel opened', async () => {
    const t = await setup();
    const band = await t.live.attach('live_needs/escaping', 'runner-a');
    const connection = await t.ws.connection();
    expect(connection.url).toBe('/live/sessions/live_needs%2Fescaping/attach');
    expect(connection.headers.authorization).toBe(`Bearer ${API_KEY}`);
    // Attaching is all the client does: the guide says not to send session.start.
    expect(connection.received).toEqual([]);
    const [record] = t.records();
    expect(record).toMatchObject({ kind: 'channel', vendor: 'openai', channel: 'runner-a', event: 'open' });
    expect(t.raw()).not.toContain(API_KEY);
    band.detach();
    await band.closed;
  });

  it('rejects, and records the failure, when the attachment is refused', async () => {
    const t = await setup({ ws: { refuseWith: 404 } });
    await expect(t.live.attach(SESSION, 'main')).rejects.toThrow('Sideband main');
    const errors = t.records().filter((r) => r.kind === 'channel' && r.event === 'error');
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(t.raw()).not.toContain(API_KEY);
  });

  it('receives events in order, with their type, arrival time and raw message', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    const connection = await t.ws.connection();
    connection.sendJson({ type: 'transport.ringing', event_id: 'e1' });
    connection.sendJson({ type: 'transport.answered', event_id: 'e2' });
    connection.sendJson({
      type: 'session.usage.updated',
      event_id: 'e3',
      usage: { seconds: 1.5 },
      context_window: { usage_ratio: 0.01 },
    });
    await settle(() => band.events.length === 3);
    expect(band.events.map((e) => e.type)).toEqual([
      'transport.ringing',
      'transport.answered',
      'session.usage.updated',
    ]);
    expect(band.events[2]?.raw).toEqual({
      type: 'session.usage.updated',
      event_id: 'e3',
      usage: { seconds: 1.5 },
      context_window: { usage_ratio: 0.01 },
    });
    for (let i = 1; i < band.events.length; i += 1) {
      expect((band.events[i]?.ms as number) >= (band.events[i - 1]?.ms as number)).toBe(true);
    }
    expect(band.first('transport.answered')?.raw.event_id).toBe('e2');
    expect(band.first('transport.failed')).toBeUndefined();
    expect(band.all('transport.ringing')).toHaveLength(1);
    expect(band.duplicates).toBe(0);
    band.detach();
    await band.closed;
  });

  it('drops an event whose event_id it has seen, counts it, and still records it', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    const connection = await t.ws.connection();
    connection.sendJson({ type: 'transport.ringing', event_id: 'e1' });
    connection.sendJson({ type: 'transport.answered', event_id: 'e2' });
    // The replay after a re-attach: the same events again, then a new one.
    connection.sendJson({ type: 'transport.ringing', event_id: 'e1' });
    connection.sendJson({ type: 'transport.answered', event_id: 'e2' });
    connection.sendJson({ type: 'session.closed', event_id: 'e3', reason: 'remote_hangup', usage: { seconds: 4 } });
    await settle(() => band.events.some((e) => e.type === 'session.closed'));
    expect(band.events.map((e) => e.raw.event_id)).toEqual(['e1', 'e2', 'e3']);
    expect(band.duplicates).toBe(2);
    expect(sideband(t.records(), 'in')).toHaveLength(5);
    band.detach();
    await band.closed;
  });

  it('dedupes per attachment: a second attachment gets the replayed events once', async () => {
    const t = await setup();
    const a = await t.live.attach(SESSION, 'runner-a');
    const b = await t.live.attach(SESSION, 'runner-b');
    (await t.ws.connection(0)).sendJson({ type: 'transport.answered', event_id: 'e1' });
    (await t.ws.connection(1)).sendJson({ type: 'transport.answered', event_id: 'e1' });
    await settle(() => a.events.length === 1 && b.events.length === 1);
    expect(a.duplicates + b.duplicates).toBe(0);
    const channels = t.records().flatMap((r) => (r.kind === 'sideband' ? [r.channel] : []));
    expect(channels.sort()).toEqual(['runner-a', 'runner-b']);
    a.detach();
    b.detach();
    await Promise.all([a.closed, b.closed]);
  });

  it('never dedupes events without an event_id, such as audio, and never records their audio', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    const connection = await t.ws.connection();
    for (let i = 0; i < 3; i += 1) connection.sendJson({ type: 'session.input_audio.append', audio: AUDIO });
    for (let i = 0; i < 3; i += 1)
      connection.sendJson({ type: 'session.output_audio.delta', delta: AUDIO, start_ms: 0, end_ms: 20 });
    // An event_id that is not a string identifies nothing.
    connection.sendJson({ type: 'odd', event_id: 7 });
    connection.sendJson({ type: 'odd', event_id: 7 });
    await settle(() => band.events.length === 8);
    expect(band.duplicates).toBe(0);
    expect(band.all('session.input_audio.append')).toHaveLength(3);
    expect(band.all('session.output_audio.delta')).toHaveLength(3);
    // The check still gets the audio; the recording gets only its size.
    expect(band.events[0]?.raw.audio).toBe(AUDIO);
    const raw = t.raw();
    expect(raw).not.toContain(AUDIO.slice(0, 24));
    expect(raw).not.toMatch(/[A-Za-z0-9+/]{200,}/);
    expect(sideband(t.records(), 'in')[0]).toEqual({
      type: 'session.input_audio.append',
      audio: `<audio:${AUDIO.length} base64 characters>`,
    });
    band.detach();
    await band.closed;
  });

  it('masks transcripts in the recording but gives the check what was said', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    (await t.ws.connection()).sendJson({
      type: 'session.input_transcript.delta',
      event_id: 'e1',
      delta: 'Hello there',
      start_ms: 0,
      end_ms: 400,
    });
    await settle(() => band.events.length === 1);
    expect(band.events[0]?.raw.delta).toBe('Hello there');
    expect(t.raw()).not.toContain('Hello there');
    expect(sideband(t.records(), 'in')[0]?.delta).toBe('xxxxx xxxxx');
    band.detach();
    await band.closed;
  });

  it('notes a message that is not JSON and carries on', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION, 'main');
    const connection = await t.ws.connection();
    connection.send('not json at all');
    connection.send('"just a string"');
    connection.send('null');
    connection.sendJson({ type: 'transport.ringing', event_id: 'e1' });
    await settle(() => band.events.length === 1);
    expect(band.events.map((e) => e.type)).toEqual(['transport.ringing']);
    // One note each: the text that is not JSON, and the two values that are JSON but not an object.
    expect(t.records().filter((r) => r.kind === 'note')).toHaveLength(3);
    band.detach();
    await band.closed;
  });

  it('notes a JSON array and does not keep it as an event', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION, 'main');
    const connection = await t.ws.connection();
    connection.sendJson([{ type: 'transport.answered', event_id: 'e0' }]);
    connection.sendJson({ type: 'transport.ringing', event_id: 'e1' });
    await settle(() => band.events.length >= 1);
    // An array has no type: kept as an event it would have an empty one, and waiters would see it.
    expect(band.events.map((e) => e.type)).toEqual(['transport.ringing']);
    expect(sideband(t.records(), 'in')).toHaveLength(1);
    const notes = t.records().flatMap((r) => (r.kind === 'note' ? [r.text] : []));
    expect(notes).toEqual(['sideband main: a message that is not a JSON object arrived']);
    band.detach();
    await band.closed;
  });

  it('gives up on a socket that never opens, closes it, and records the failure once', async () => {
    const t = await setup({ ws: { neverAnswer: true } });
    const started = Date.now();
    await expect(t.live.attach(SESSION, 'main', 80)).rejects.toThrow('did not open within 80 ms');
    expect(Date.now() - started).toBeLessThan(2_000);
    // The socket is closed, not left to open later on a call nobody is watching.
    await settle(() => t.ws.stalled[0]?.closed === true, 3_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const errors = t.records().filter((r) => r.kind === 'channel' && r.event === 'error');
    expect(errors).toHaveLength(1);
    expect(t.records().some((r) => r.kind === 'channel' && r.event === 'open')).toBe(false);
  });

  it('refuses to send on a channel that is no longer open, and records nothing as sent', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION, 'main');
    expect(band.open).toBe(true);
    (await t.ws.connection()).close(1000, 'bye');
    await band.closed;
    expect(band.open).toBe(false);
    expect(() => band.send({ type: 'session.instructions.append', content: 'x' })).toThrow('is not open');
    expect(sideband(t.records(), 'out')).toEqual([]);
    // closeSession does not try to send either: it only waits.
    expect(await band.closeSession(20)).toBeNull();
  });

  it('gives sent events an ID of their own unless they have one, sends them and records them', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION, 'runner-a');
    const connection = await t.ws.connection();
    const first = band.send({
      type: 'session.instructions.append',
      delegation_id: null,
      content: 'The caller is waiting',
    });
    const second = band.send({ type: 'session.input_audio.mute' });
    const own = band.send({
      type: 'session.commentary.append',
      event_id: 'mine-1',
      delegation_id: 'd1',
      content: 'One moment',
    });
    expect(first).toBe('p0_runner-a_1');
    expect(second).toBe('p0_runner-a_2');
    expect(own).toBe('mine-1');
    const got = [await connection.nextMessage(), await connection.nextMessage(), await connection.nextMessage()].map(
      (m) => JSON.parse(m),
    );
    expect(got).toStrictEqual([
      {
        type: 'session.instructions.append',
        delegation_id: null,
        content: 'The caller is waiting',
        event_id: 'p0_runner-a_1',
      },
      { type: 'session.input_audio.mute', event_id: 'p0_runner-a_2' },
      { type: 'session.commentary.append', event_id: 'mine-1', delegation_id: 'd1', content: 'One moment' },
    ]);
    const out = sideband(t.records(), 'out');
    expect(out.map((m) => m.event_id)).toEqual(['p0_runner-a_1', 'p0_runner-a_2', 'mine-1']);
    expect(out.map((m) => m.type)).toEqual([
      'session.instructions.append',
      'session.input_audio.mute',
      'session.commentary.append',
    ]);
    // What we told the model is masked like any other speech.
    expect(t.raw()).not.toContain('The caller is waiting');
    band.detach();
    await band.closed;
  });

  it('waitFor returns an event already received, honours sinceMs, waits for a later one, and gives null on timeout', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    const connection = await t.ws.connection();
    connection.sendJson({ type: 'transport.ringing', event_id: 'e1' });
    await settle(() => band.events.length === 1);
    const already = await band.waitFor((e) => e.type === 'transport.ringing', 5);
    expect(already?.raw.event_id).toBe('e1');

    const after = (band.events[0]?.ms as number) + 0.001;
    const started = Date.now();
    expect(await band.waitForType(['transport.ringing'], 40, after)).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(Date.now() - started).toBeLessThan(900);

    const later = band.waitForType(['transport.failed', 'transport.answered'], 1000);
    const other = band.waitFor((e) => e.type === 'session.closed', 1000);
    connection.sendJson({ type: 'session.usage.updated', event_id: 'e2', usage: { seconds: 1 } });
    connection.sendJson({ type: 'transport.answered', event_id: 'e3' });
    expect((await later)?.raw.event_id).toBe('e3');
    connection.sendJson({ type: 'session.closed', event_id: 'e4', reason: 'remote_hangup', usage: { seconds: 2 } });
    expect((await other)?.raw.reason).toBe('remote_hangup');
    band.detach();
    await band.closed;
  });

  it('closeSession sends session.close once and returns session.closed with the final usage', async () => {
    const t = await setup({
      ws: {
        onConnection: (connection) => {
          void connection.nextMessage().then((text) => {
            if (JSON.parse(text).type === 'session.close') {
              connection.sendJson({
                type: 'session.closed',
                event_id: 'e9',
                reason: 'close_requested',
                usage: { seconds: 12.4 },
              });
              connection.close(1000, 'done');
            }
          });
        },
      },
    });
    const band = await t.live.attach(SESSION);
    const closed = await band.closeSession(1000);
    expect(closed?.type).toBe('session.closed');
    expect(closed?.raw).toMatchObject({ reason: 'close_requested', usage: { seconds: 12.4 } });
    const connection = await t.ws.connection();
    expect(connection.received.map((m) => JSON.parse(m).type)).toEqual(['session.close']);
    expect(await band.closed).toMatchObject({ code: 1000 });
    const records = t.records();
    expect(records.filter((r) => r.kind === 'channel').map((r) => (r.kind === 'channel' ? r.event : ''))).toEqual([
      'open',
      'close',
    ]);
    // Asked again after the session closed, it sends nothing and still answers.
    expect((await band.closeSession(20))?.type).toBe('session.closed');
    expect(sideband(t.records(), 'out')).toHaveLength(1);
  });

  it('closeSession gives null when the session never confirms', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    const started = Date.now();
    expect(await band.closeSession(40)).toBeNull();
    expect(Date.now() - started).toBeLessThan(900);
    band.detach();
    await band.closed;
  });

  it('detach closes this attachment only, without asking the session to close', async () => {
    const t = await setup();
    const a = await t.live.attach(SESSION, 'runner-a');
    const b = await t.live.attach(SESSION, 'runner-b');
    const first = await t.ws.connection(0);
    const second = await t.ws.connection(1);
    a.detach();
    await a.closed;
    await settle(() => !first.open);
    expect(first.received).toEqual([]);
    expect(second.open).toBe(true);
    second.sendJson({ type: 'transport.answered', event_id: 'e1' });
    await settle(() => b.events.length === 1);
    expect(a.events).toHaveLength(0);
    const closes = t.records().filter((r) => r.kind === 'channel' && r.event === 'close');
    expect(closes).toHaveLength(1);
    expect(closes[0]?.kind === 'channel' && closes[0].channel).toBe('runner-a');
    b.detach();
    await b.closed;
  });

  it('resolves closed with the code when the vendor drops the channel', async () => {
    const t = await setup();
    const band = await t.live.attach(SESSION);
    (await t.ws.connection()).close(1011, 'server restart');
    const closed = await band.closed;
    expect(closed.code).toBe(1011);
    expect(closed.reason).toBe('server restart');
    const close = t.records().find((r) => r.kind === 'channel' && r.event === 'close');
    expect(close?.kind === 'channel' && close.detail).toBe('1011 server restart');
  });
});
