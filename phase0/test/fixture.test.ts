import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  type FixtureInput,
  FixtureRecordSchema,
  FixtureWriter,
  readFixture,
  TRAFFIC_FILE,
  toRawRequest,
} from '../src/fixture.ts';
import { PLACEHOLDER_ORIGIN, REDACTED, Redactor } from '../src/redact.ts';

const SECRET = 'fixture-test-secret-value-0001';
const PASSWORD = 'Fixture-Trunk-Passw0rd';
const ORIGIN = 'https://fixture-tunnel.example.net';
const ACCOUNT = `AC${'12ab'.repeat(8)}`;
const AUDIO = Buffer.alloc(600, 3).toString('base64');

function setup(now?: () => number): { dir: string; writer: FixtureWriter; file: string } {
  const dir = join(mkdtempSync(join(tmpdir(), 'phase0-fixture-')), 'nested', 'run');
  const redactor = new Redactor({ secrets: { KEY: SECRET, P0_TRUNK_PASSWORD: PASSWORD }, publicOrigin: ORIGIN });
  return { dir, writer: new FixtureWriter(dir, redactor, now), file: join(dir, TRAFFIC_FILE) };
}

const EVERY_KIND: FixtureInput[] = [
  {
    kind: 'webhook',
    vendor: 'openai',
    verified: true,
    request: {
      method: 'POST',
      url: `${ORIGIN}/hooks/openai`,
      headers: { 'content-type': 'application/json', 'webhook-id': 'msg_1', 'webhook-signature': 'v1,c2lnbmF0dXJl' },
      body: JSON.stringify({
        id: 'evt_1',
        type: 'live.transport.incoming',
        data: {
          type: 'sip',
          session_id: 'live_abcdef123',
          sip_headers: [{ name: 'From', value: '"+16045550177" <sip:+16045550177@x.example>' }],
        },
      }),
    },
    response: { status: 200, headers: {}, body: null },
  },
  {
    kind: 'webhook',
    vendor: 'twilio',
    verified: null,
    request: {
      method: 'POST',
      url: `${ORIGIN}/hooks/twilio/call-status?task=1`,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'c2ln' },
      body: `AccountSid=${ACCOUNT}&To=%2B16045550177&Called=6045550177&CallStatus=ringing`,
    },
    response: {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_token: 'answer-secret', ok: 1 }),
    },
  },
  {
    kind: 'rest',
    vendor: 'openai',
    request: {
      method: 'POST',
      url: 'https://api.openai.com/v1/live/sessions',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({
        transport: { destination: '+16045550177', trunk: { auth: { username: 'u', password: PASSWORD } } },
      }),
    },
    response: {
      status: 201,
      headers: { 'content-type': 'application/json' },
      body: '{"session":{"id":"live_abcdef123"}}',
    },
  },
  {
    kind: 'rest',
    vendor: 'twilio',
    request: {
      method: 'GET',
      url: `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Calls.json?To=%2B16045550177`,
      headers: {},
      body: null,
    },
    response: null,
    error: `TypeError: fetch failed for ${SECRET}`,
  },
  {
    kind: 'sideband',
    vendor: 'openai',
    session: 'live_abcdef123',
    channel: 'main',
    direction: 'in',
    message: { type: 'session.input_audio.append', audio: AUDIO },
  },
  {
    kind: 'sideband',
    vendor: 'openai',
    session: 'live_abcdef123',
    channel: 'main',
    direction: 'in',
    message: { type: 'session.input_transcript.delta', event_id: 'e1', delta: 'my card is 4242' },
  },
  {
    kind: 'sideband',
    vendor: 'openai',
    session: 'live_abcdef123',
    channel: 'main',
    direction: 'out',
    message: { type: 'session.close', event_id: 'p0_main_1' },
  },
  { kind: 'channel', vendor: 'openai', session: 'live_abcdef123', channel: 'main', event: 'open' },
  {
    kind: 'channel',
    vendor: 'openai',
    session: 'live_abcdef123',
    channel: 'main',
    event: 'close',
    detail: `1000 bye ${SECRET}`,
  },
  { kind: 'note', text: `the callee +1 (604) 555-0177 said hello; key ${SECRET}` },
];

describe('FixtureWriter and readFixture', () => {
  it('creates the folder, and what it wrote reads back equal to what write returned', () => {
    const { writer, file } = setup();
    const written = EVERY_KIND.map((input) => writer.write(input));
    const read = readFixture(file);
    expect(read).toEqual(written);
    expect(read.map((r) => r.kind)).toEqual(EVERY_KIND.map((r) => r.kind));
  });

  it('numbers records from 1 without gaps, with times that never go back', () => {
    let clock = Date.UTC(2026, 11, 8, 6, 31, 8);
    const { writer, file } = setup(() => clock);
    for (const [i, input] of EVERY_KIND.entries()) {
      clock += i % 2 === 0 ? 0 : 12.3456;
      writer.write(input);
    }
    const read = readFixture(file);
    expect(read.map((r) => r.seq)).toEqual(EVERY_KIND.map((_, i) => i + 1));
    for (let i = 1; i < read.length; i += 1) {
      expect((read[i]?.ms as number) >= (read[i - 1]?.ms as number)).toBe(true);
      expect((read[i]?.at as string) >= (read[i - 1]?.at as string)).toBe(true);
    }
    expect(read[0]?.ms).toBe(0);
    expect(read[0]?.at).toBe('2026-12-08T06:31:08.000Z');
    // Rounded to a thousandth of a millisecond, not to float noise.
    expect(read[1]?.ms).toBe(12.346);
    expect(writer.elapsed()).toBeCloseTo(12.3456 * 5, 2);
  });

  it('writes one JSON object per line and appends', () => {
    const { writer, file } = setup();
    writer.note('one\ntwo');
    writer.note('three');
    const lines = readFileSync(file, 'utf8').split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    expect(JSON.parse(lines[0] as string).text).toBe('one\ntwo');
    expect(readFixture(file).map((r) => (r.kind === 'note' ? r.text : ''))).toEqual(['one\ntwo', 'three']);
  });

  it('lets nothing unredacted reach the file', () => {
    const { writer, file } = setup();
    for (const input of EVERY_KIND) writer.write(input);
    const raw = readFileSync(file, 'utf8');
    for (const leak of [
      SECRET,
      PASSWORD,
      'fixture-tunnel',
      ACCOUNT,
      '6045550177',
      '555-0177',
      'abcdef123',
      'c2lnbmF0dXJl',
      'answer-secret',
      '4242',
      AUDIO.slice(0, 32),
    ]) {
      expect(raw).not.toContain(leak);
    }
    const read = readFixture(file);
    const [openaiHook, twilioHook, rest] = read;
    if (openaiHook?.kind !== 'webhook' || twilioHook?.kind !== 'webhook' || rest?.kind !== 'rest')
      throw new Error('order');
    expect(openaiHook.request.url).toBe(`${PLACEHOLDER_ORIGIN}/hooks/openai`);
    expect(openaiHook.request.headers['webhook-signature']).toBe(REDACTED);
    expect(openaiHook.request.headers['webhook-id']).toBe('msg_1');
    expect(twilioHook.request.url).toBe(`${PLACEHOLDER_ORIGIN}/hooks/twilio/call-status?task=1`);
    const form = new URLSearchParams(twilioHook.request.body ?? '');
    expect(form.get('To')).toMatch(/^\+1604555 ?01[0-9]{2}$/);
    expect(form.get('Called')).toBe(form.get('To')?.slice(2));
    expect(form.get('CallStatus')).toBe('ringing');
    // The answer's content type was written with capitals: its JSON is still read as JSON.
    expect(JSON.parse(twilioHook.response.body ?? '')).toEqual({ auth_token: REDACTED, ok: 1 });
    expect(rest.request.headers.authorization).toBe(REDACTED);
    expect(JSON.parse(rest.request.body ?? '').transport.trunk.auth).toEqual({ username: 'u', password: REDACTED });
  });

  it('redacts the query of a recorded URL parameter by parameter, after decoding', () => {
    const { writer, file } = setup();
    const recording = `RE${'aaaabbbbccccdddd'.repeat(2)}`;
    const query = new URLSearchParams({
      RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Recordings/${recording}`,
      To: 'sip:proj_abc123DEF456@sip.api.openai.com',
      From: '6045550177',
      AuthToken: 'not-known-to-the-redactor',
      CallerName: 'SMITH JOHN',
    }).toString();
    const record = writer.write({
      kind: 'webhook',
      vendor: 'twilio',
      verified: null,
      request: { method: 'GET', url: `${ORIGIN}/hooks/twilio/voicemail?task=1&${query}`, headers: {}, body: null },
      response: { status: 200, headers: {}, body: null },
    });
    const raw = readFileSync(file, 'utf8');
    for (const leak of [ACCOUNT, recording, 'abc123DEF456', '6045550177', 'not-known', 'SMITH', 'fixture-tunnel']) {
      expect(raw).not.toContain(leak);
    }
    if (record.kind !== 'webhook') throw new Error('kind');
    const url = new URL(record.request.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${PLACEHOLDER_ORIGIN}/hooks/twilio/voicemail`);
    expect(url.searchParams.get('task')).toBe('1');
    expect(url.searchParams.get('AuthToken')).toBe(REDACTED);
    expect(url.searchParams.get('From')).toMatch(/^604555 ?01[0-9]{2}$/);
    expect(url.searchParams.get('CallerName')).toBe('xxxxx xxxx');
    expect(url.searchParams.get('RecordingUrl')).toMatch(/\/Accounts\/AC[0-9]{32}\/Recordings\/RE[0-9]{32}$/);
  });

  it('records response headers from an allowlist, and request headers as they came apart from secrets', () => {
    const { writer } = setup();
    const sent = {
      'Content-Type': 'application/json',
      'content-length': '2',
      Date: 'Tue, 08 Dec 2026 06:31:08 GMT',
      'Retry-After': '3',
      'X-RateLimit-Remaining-Requests': '99',
      'Twilio-Request-Id': 'RQ1',
      'X-Twilio-Concurrent-Requests': '1',
      'openai-processing-ms': '12',
      'x-request-id': 'req_1',
      'openai-organization': 'someone-personal-1a2b3c',
      'openai-project': 'proj_abc123DEF456',
      'set-cookie': '__cf_bm=abc; path=/',
      'cf-ray': '8f0-YVR',
      server: 'cloudflare',
      'x-envoy-upstream-service-time': '5',
    };
    const rest = writer.write({
      kind: 'rest',
      vendor: 'openai',
      request: {
        method: 'GET',
        url: 'https://api.openai.com/v1/x',
        headers: { 'X-Custom': 'kept', Authorization: `Bearer ${SECRET}` },
        body: null,
      },
      response: { status: 200, headers: sent, body: '{}' },
    });
    if (rest.kind !== 'rest' || rest.response === null) throw new Error('kind');
    expect(rest.response.headers).toEqual({
      'content-type': 'application/json',
      'content-length': '2',
      date: 'Tue, 08 Dec 2026 06:31:08 GMT',
      'retry-after': '3',
      'x-ratelimit-remaining-requests': '99',
      'twilio-request-id': 'RQ1',
      'x-twilio-concurrent-requests': '1',
      'openai-processing-ms': '12',
      'x-request-id': 'req_1',
    });
    expect(rest.request.headers).toEqual({ 'x-custom': 'kept', authorization: REDACTED });
    const hook = writer.write({
      kind: 'webhook',
      vendor: 'twilio',
      verified: null,
      request: {
        method: 'POST',
        url: `${ORIGIN}/hooks/twilio/x`,
        headers: { 'User-Agent': 'TwilioProxy/1.1', 'X-Home-Region': 'us1', 'X-Twilio-Signature': 'c2ln' },
        body: null,
      },
      response: { status: 200, headers: { 'Content-Type': 'text/xml', 'X-Powered-By': 'us' }, body: '<Response/>' },
    });
    if (hook.kind !== 'webhook') throw new Error('kind');
    expect(hook.request.headers).toEqual({
      'user-agent': 'TwilioProxy/1.1',
      'x-home-region': 'us1',
      'x-twilio-signature': REDACTED,
    });
    expect(hook.response.headers).toEqual({ 'content-type': 'text/xml' });
  });

  it('writes no audio and no speech for a sideband message of an unknown shape, in either direction', () => {
    const { writer, file } = setup();
    const frame = Buffer.alloc(160, 0x7f).toString('base64');
    for (const direction of ['in', 'out'] as const) {
      writer.write({
        kind: 'sideband',
        vendor: 'openai',
        session: 'live_abcdef123',
        channel: 'main',
        direction,
        message: {
          type: 'session.surprise',
          event_id: 'e7',
          start_ms: 40,
          audio: frame,
          item: { transcript: 'my name is John Smith', bytes: frame },
          digits: '987654',
        },
      });
    }
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(frame.slice(0, 24));
    expect(raw).not.toMatch(/John|Smith|987654/);
    const [first] = readFixture(file);
    if (first?.kind !== 'sideband') throw new Error('kind');
    expect(first.message).toEqual({
      type: 'session.surprise',
      event_id: 'e7',
      start_ms: 40,
      audio: `<audio:${frame.length} base64 characters>`,
      item: { transcript: 'xx xxxx xx xxxx xxxxx', bytes: `<base64:${frame.length} characters>` },
      digits: 'xxxxxx',
    });
  });

  it('refuses a record that is not in the format, and writes nothing for it', () => {
    const { writer, file } = setup();
    writer.note('kept');
    const junk: unknown[] = [
      {
        kind: 'webhook',
        vendor: 'telnyx',
        verified: null,
        request: { method: 'GET', url: 'x', headers: {}, body: null },
        response: { status: 200, headers: {}, body: null },
      },
      { kind: 'note', text: 'x', extra: 1 },
      { kind: 'sideband', vendor: 'openai', session: 's', channel: 'c', direction: 'sideways', message: {} },
      { kind: 'channel', vendor: 'openai', session: 's', channel: 'c', event: 'opened' },
      {
        kind: 'rest',
        vendor: 'openai',
        request: { method: 'GET', url: 'x', headers: {}, body: null },
        response: { status: 200.5, headers: {}, body: null },
      },
      { kind: 'unknown' },
    ];
    for (const input of junk) expect(() => writer.write(input as FixtureInput)).toThrow();
    expect(readFixture(file)).toHaveLength(1);
    // The refused records did not use up sequence numbers.
    expect(writer.write({ kind: 'note', text: 'next' }).seq).toBe(2);
  });
});

describe('FixtureRecordSchema and readFixture', () => {
  const base = { seq: 1, at: '2026-12-08T06:31:08.000Z', ms: 0 };

  it('rejects junk', () => {
    const junk: unknown[] = [
      null,
      'text',
      [],
      {},
      { ...base, kind: 'note' },
      { ...base, kind: 'note', text: 'x', seq: 0 },
      { ...base, kind: 'note', text: 'x', seq: 1.5 },
      { ...base, kind: 'note', text: 'x', ms: -1 },
      { ...base, kind: 'note', text: 'x', surprise: true },
      { kind: 'note', text: 'x' },
      {
        ...base,
        kind: 'rest',
        vendor: 'openai',
        request: { method: 'GET', url: 'x', headers: { a: 1 }, body: null },
        response: null,
      },
      { ...base, kind: 'rest', vendor: 'openai', request: { method: 'GET', url: 'x', headers: {} }, response: null },
      {
        ...base,
        kind: 'webhook',
        vendor: 'openai',
        verified: 'yes',
        request: { method: 'GET', url: 'x', headers: {}, body: null },
        response: { status: 200, headers: {}, body: null },
      },
      {
        ...base,
        kind: 'webhook',
        vendor: 'openai',
        verified: null,
        request: { method: 'GET', url: 'x', headers: {}, body: null },
        response: null,
      },
    ];
    for (const record of junk) expect(FixtureRecordSchema.safeParse(record).success).toBe(false);
    expect(FixtureRecordSchema.safeParse({ ...base, kind: 'note', text: '' }).success).toBe(true);
  });

  it('throws on a file with a broken or foreign line, and skips blank lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phase0-fixture-'));
    const good = JSON.stringify({ ...base, kind: 'note', text: 'ok' });
    writeFileSync(join(dir, 'blank.jsonl'), `\n${good}\n\n  \n${good}\n`);
    expect(readFixture(join(dir, 'blank.jsonl'))).toHaveLength(2);
    writeFileSync(join(dir, 'crlf.jsonl'), `${good}\r\n${good}\r\n`);
    expect(readFixture(join(dir, 'crlf.jsonl'))).toHaveLength(2);
    writeFileSync(join(dir, 'broken.jsonl'), `${good}\n{"kind":\n`);
    expect(() => readFixture(join(dir, 'broken.jsonl'))).toThrow();
    writeFileSync(join(dir, 'foreign.jsonl'), `${good}\n{"kind":"mystery"}\n`);
    expect(() => readFixture(join(dir, 'foreign.jsonl'))).toThrow();
  });
});

describe('toRawRequest', () => {
  it('gives the method, the URL, lower-case headers and the exact bytes of the body', () => {
    const { writer } = setup();
    const body = '{"text":"déjà vu ✓","n":1}';
    const record = writer.write({
      kind: 'webhook',
      vendor: 'openai',
      verified: false,
      request: {
        method: 'POST',
        url: `${ORIGIN}/hooks/openai?a=1`,
        headers: { 'Content-Type': 'application/json', 'Webhook-Id': 'msg_9', 'X-Mixed-Case': 'Kept As Is' },
        body,
      },
      response: { status: 200, headers: {}, body: null },
    });
    if (record.kind !== 'webhook') throw new Error('kind');
    const raw = toRawRequest(record);
    expect(raw.method).toBe('POST');
    expect(raw.url).toBe(`${PLACEHOLDER_ORIGIN}/hooks/openai?a=1`);
    expect(raw.headers).toEqual({
      'content-type': 'application/json',
      'webhook-id': 'msg_9',
      'x-mixed-case': 'Kept As Is',
    });
    expect(raw.body).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(raw.body).equals(Buffer.from(body, 'utf8'))).toBe(true);
  });

  it('gives no bytes for a webhook without a body', () => {
    const { writer } = setup();
    const record = writer.write({
      kind: 'webhook',
      vendor: 'twilio',
      verified: null,
      request: { method: 'GET', url: `${ORIGIN}/twiml/x`, headers: {}, body: null },
      response: { status: 200, headers: {}, body: null },
    });
    if (record.kind !== 'webhook') throw new Error('kind');
    expect(toRawRequest(record).body).toHaveLength(0);
  });
});
