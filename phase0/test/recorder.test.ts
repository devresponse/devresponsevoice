import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@devresponse/voice-testing';
import { FixtureWriter, readFixture, TRAFFIC_FILE } from '../src/fixture.ts';
import { EMPTY_TWIML, MAX_BODY_BYTES, type Recorder, type RecorderOptions, startRecorder } from '../src/recorder.ts';
import { PLACEHOLDER_ORIGIN, REDACTED, Redactor } from '../src/redact.ts';
import { standardWebhookSignature, twilioSignature } from '../src/signatures.ts';

const ORIGIN = 'https://recorder-tunnel.example.net';
const WEBHOOK_SECRET = `whsec_${Buffer.from('recorder-test-webhook-key-000001').toString('base64')}`;
const AUTH_TOKEN = 'recorder-test-auth-token-0001';
const SHARED_KEY = 'recorder-test-shared-key-0001';

let open: Recorder[] = [];
afterEach(async () => {
  await Promise.all(open.map((recorder) => recorder.close().catch(() => {})));
  open = [];
});

async function setup(extra: Partial<RecorderOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-recorder-'));
  const redactor = new Redactor({
    secrets: { OPENAI_WEBHOOK_SECRET: WEBHOOK_SECRET, TWILIO_AUTH_TOKEN: AUTH_TOKEN, SHARED: SHARED_KEY },
    publicOrigin: ORIGIN,
  });
  const writer = new FixtureWriter(dir, redactor);
  const logs: string[] = [];
  const recorder = await startRecorder({
    port: 0,
    publicOrigin: ORIGIN,
    writer,
    openaiWebhookSecret: WEBHOOK_SECRET,
    twilioAuthToken: AUTH_TOKEN,
    twilioSharedKeys: { KY1: SHARED_KEY },
    log: (line) => logs.push(line),
    ...extra,
  });
  open.push(recorder);
  const file = join(dir, TRAFFIC_FILE);
  return {
    recorder,
    logs,
    file,
    base: `http://127.0.0.1:${recorder.port}`,
    records: () => {
      try {
        return readFixture(file);
      } catch {
        return [];
      }
    },
  };
}

function openaiHook(base: string, body: string, signature?: string, id = 'msg_1'): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return fetch(`${base}/hooks/openai`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signature ?? standardWebhookSignature(WEBHOOK_SECRET, id, timestamp, body),
    },
    body,
  });
}

const INCOMING = JSON.stringify({
  object: 'event',
  id: 'evt_incoming0001',
  type: 'live.transport.incoming',
  created_at: 1_765_175_468,
  data: { type: 'sip', session_id: 'live_recorder001', sip_headers: [{ name: 'X-DR-Task', value: 'task_1' }] },
});

describe('startRecorder', () => {
  it('listens on a free port when given port 0, and answers /healthz without recording it', async () => {
    const t = await setup();
    expect(t.recorder.port).toBeGreaterThan(0);
    const res = await fetch(`${t.base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', recorder: 'phase0' });
    expect(t.recorder.hooks()).toHaveLength(0);
    expect(t.records()).toHaveLength(0);
  });

  it('answers 404 for unknown paths and records nothing', async () => {
    const t = await setup();
    for (const path of ['/', '/hooks', '/hooks/twilio', '/hooks/telnyx/x', '/twiml', '/favicon.ico', '/healthz/../x']) {
      const res = await fetch(`${t.base}${path}`, {
        method: path === '/' ? 'POST' : 'GET',
        ...(path === '/' ? { body: 'x' } : {}),
      });
      expect(res.status).toBe(404);
      await res.text();
    }
    expect(t.recorder.hooks()).toHaveLength(0);
    expect(t.records()).toHaveLength(0);
  });

  it('verifies an OpenAI webhook with a good signature, answers 200 and records it', async () => {
    const t = await setup();
    const res = await openaiHook(t.base, INCOMING);
    expect(res.status).toBe(200);
    const [hook] = t.recorder.hooks();
    expect(hook).toMatchObject({
      vendor: 'openai',
      method: 'POST',
      path: '/hooks/openai',
      url: `${ORIGIN}/hooks/openai`,
      verified: true,
      body: INCOMING,
    });
    expect(hook?.json).toEqual(JSON.parse(INCOMING));
    expect(hook?.headers['webhook-id']).toBe('msg_1');
    expect(hook?.ms).toBeGreaterThanOrEqual(0);
    const [record] = t.records();
    if (record?.kind !== 'webhook') throw new Error('kind');
    expect(record.verified).toBe(true);
    expect(record.vendor).toBe('openai');
    expect(record.request.url).toBe(`${PLACEHOLDER_ORIGIN}/hooks/openai`);
    expect(record.request.headers['webhook-signature']).toBe(REDACTED);
    expect(record.response).toEqual({ status: 200, headers: {}, body: null });
    expect(JSON.parse(record.request.body ?? '').data.sip_headers).toEqual([{ name: 'X-DR-Task', value: 'task_1' }]);
  });

  it('marks an OpenAI webhook with a bad signature as not verified, and still answers 200 and records it', async () => {
    const t = await setup();
    const res = await openaiHook(t.base, INCOMING, 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
    expect(res.status).toBe(200);
    expect(t.recorder.hooks()[0]?.verified).toBe(false);
    const [record] = t.records();
    expect(record?.kind === 'webhook' && record.verified).toBe(false);
    expect(t.logs.join('\n')).toContain('signature did NOT verify');
  });

  it('does not verify a signed body that was changed on the way', async () => {
    const t = await setup();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = standardWebhookSignature(WEBHOOK_SECRET, 'msg_1', timestamp, INCOMING);
    await fetch(`${t.base}/hooks/openai`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'msg_1',
        'webhook-timestamp': timestamp,
        'webhook-signature': signature,
      },
      body: INCOMING.replace('task_1', 'task_2'),
    });
    expect(t.recorder.hooks()[0]?.verified).toBe(false);
  });

  it('reports null, not false, when it holds no key for the vendor', async () => {
    const t = await setup({ openaiWebhookSecret: undefined, twilioAuthToken: undefined, twilioSharedKeys: undefined });
    await openaiHook(t.base, INCOMING);
    await fetch(`${t.base}/hooks/twilio/call-status`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'abc' },
      body: 'CallStatus=ringing',
    });
    expect(t.recorder.hooks().map((h) => h.verified)).toEqual([null, null]);
  });

  it('verifies a Twilio form callback signed over the public URL with its query string', async () => {
    const t = await setup();
    const path = '/hooks/twilio/call-status?task=t%201&n=2';
    const params = { CallSid: `CA${'1a'.repeat(16)}`, CallStatus: 'ringing', To: '+14155550100', From: '+14155550101' };
    const signature = twilioSignature(AUTH_TOKEN, `${ORIGIN}${path}`, params);
    const res = await fetch(`${t.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', 'x-twilio-signature': signature },
      body: new URLSearchParams(params).toString(),
    });
    expect(res.status).toBe(204);
    const [hook] = t.recorder.hooks();
    expect(hook?.verified).toBe(true);
    expect(hook?.vendor).toBe('twilio');
    expect(hook?.path).toBe('/hooks/twilio/call-status');
    expect(hook?.url).toBe(`${ORIGIN}${path}`);
    expect(hook?.params).toEqual({ task: 't 1', n: '2', ...params });
    expect(hook?.json).toBeNull();
    // Signed over the local address instead, it must not verify: Twilio signs the URL it called.
    const local = twilioSignature(AUTH_TOKEN, `${t.base}${path}`, params);
    await fetch(`${t.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': local },
      body: new URLSearchParams(params).toString(),
    });
    expect(t.recorder.hooks()[1]?.verified).toBe(false);
    const raw = readFileSync(t.file, 'utf8');
    expect(raw).not.toContain(signature);
    expect(raw).not.toContain('recorder-tunnel');
  });

  it('verifies a Twilio GET, which signs the URL alone, and fails one without a signature', async () => {
    const t = await setup();
    const path = '/twiml/bridge?task=1';
    const signature = twilioSignature(AUTH_TOKEN, `${ORIGIN}${path}`, {});
    const res = await fetch(`${t.base}${path}`, { headers: { 'x-twilio-signature': signature } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/xml');
    expect(await res.text()).toBe(EMPTY_TWIML);
    await (await fetch(`${t.base}${path}`)).text();
    expect(t.recorder.hooks().map((h) => h.verified)).toEqual([true, false]);
    const [record] = t.records();
    expect(record?.kind === 'webhook' && record.request.body).toBeNull();
    expect(record?.kind === 'webhook' && record.response.body).toBe(EMPTY_TWIML);
  });

  it('verifies a callback signed with a shared key and SHA-256, and not one naming an unknown key', async () => {
    const t = await setup();
    const path = '/hooks/twilio/amd';
    const params = { AnsweredBy: 'human', MachineDetectionDuration: '1200' };
    const post = (settings: string, key: string) =>
      fetch(`${t.base}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': twilioSignature(key, `${ORIGIN}${path}`, params, 'sha256'),
          'x-twilio-webhooks-signature-settings': settings,
        },
        body: new URLSearchParams(params).toString(),
      });
    await post('key=KY1,algorithm=HMAC_SHA256', SHARED_KEY);
    await post('key=KY1,algorithm=HMAC_SHA256', AUTH_TOKEN);
    await post('key=KY-unknown,algorithm=HMAC_SHA256', SHARED_KEY);
    expect(t.recorder.hooks().map((h) => h.verified)).toEqual([true, false, null]);
  });

  it('checks the body hash of a Twilio JSON callback, which the signature does not cover', async () => {
    const t = await setup();
    const body = JSON.stringify({ CallSid: 'CA1', CallStatus: 'completed' });
    const hash = createHash('sha256').update(body).digest('hex');
    const path = `/hooks/twilio/json?bodySHA256=${hash}`;
    const signature = twilioSignature(AUTH_TOKEN, `${ORIGIN}${path}`, {});
    const post = (sent: string) =>
      fetch(`${t.base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-twilio-signature': signature },
        body: sent,
      });
    await post(body);
    await post(body.replace('completed', 'failed'));
    expect(t.recorder.hooks().map((h) => h.verified)).toEqual([true, false]);
    expect(t.recorder.hooks()[0]?.json).toEqual(JSON.parse(body));
  });

  it("returns a handler's answer and records it", async () => {
    const t = await setup();
    const twiml = '<?xml version="1.0" encoding="UTF-8"?><Response><Say>hello +14165550188</Say></Response>';
    const off = t.recorder.on('/twiml/hello', (hook) => ({
      status: 200,
      headers: { 'Content-Type': 'text/xml', 'X-Seen': hook.params.n ?? '' },
      body: twiml,
    }));
    const res = await fetch(`${t.base}/twiml/hello?n=7`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'CallSid=CA1',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-seen')).toBe('7');
    expect(await res.text()).toBe(twiml);
    const [record] = t.records();
    if (record?.kind !== 'webhook') throw new Error('kind');
    expect(record.response.status).toBe(200);
    expect(record.response.headers['content-type']).toBe('text/xml');
    expect(record.response.body).toContain('<Say>hello +1416555');
    expect(record.response.body).not.toContain('0188');
    // Once removed, the default answers again; a handler for another path never ran.
    off();
    const after = await fetch(`${t.base}/twiml/hello`);
    expect(await after.text()).toBe(EMPTY_TWIML);
  });

  it('matches a handler on the exact path only', async () => {
    const t = await setup();
    let calls = 0;
    t.recorder.on('/hooks/twilio/amd', () => {
      calls += 1;
      return { status: 201 };
    });
    expect((await fetch(`${t.base}/hooks/twilio/amd`, { method: 'POST' })).status).toBe(201);
    expect((await fetch(`${t.base}/hooks/twilio/amd/extra`, { method: 'POST' })).status).toBe(204);
    expect((await fetch(`${t.base}/hooks/twilio/am`, { method: 'POST' })).status).toBe(204);
    expect(calls).toBe(1);
  });

  it('takes /hooks/openai and what is under it for OpenAI, and nothing that merely starts with it', async () => {
    const t = await setup();
    expect((await fetch(`${t.base}/hooks/openaiXYZ`, { method: 'POST', body: INCOMING })).status).toBe(404);
    expect((await fetch(`${t.base}/hooks/openai-old`, { method: 'POST', body: INCOMING })).status).toBe(404);
    expect(t.records()).toEqual([]);
    expect(t.recorder.hooks()).toEqual([]);
    expect((await fetch(`${t.base}/hooks/openai/extra`, { method: 'POST', body: INCOMING })).status).toBe(200);
    expect((await openaiHook(t.base, INCOMING)).status).toBe(200);
    expect(t.recorder.hooks().map((hook) => [hook.vendor, hook.path])).toEqual([
      ['openai', '/hooks/openai/extra'],
      ['openai', '/hooks/openai'],
    ]);
  });

  it('answers with the default and still records when a handler returns a status that is not one', async () => {
    const t = await setup();
    t.recorder.on('/hooks/openai', () => ({ status: 99_999 }));
    t.recorder.on('/twiml/zero', () => ({ status: 0, body: 'never sent' }));
    t.recorder.on('/hooks/twilio/text', () => ({ status: Number.NaN }));
    expect((await openaiHook(t.base, INCOMING)).status).toBe(200);
    const twiml = await fetch(`${t.base}/twiml/zero`);
    expect(twiml.status).toBe(200);
    expect(await twiml.text()).toBe(EMPTY_TWIML);
    expect((await fetch(`${t.base}/hooks/twilio/text`, { method: 'POST' })).status).toBe(204);
    expect(t.records().map((r) => (r.kind === 'webhook' ? r.response.status : null))).toEqual([200, 200, 204]);
    expect(t.recorder.hooks()).toHaveLength(3);
    expect(t.logs.join('\n')).toContain('returned the status 99999, which is not an HTTP status');
  });

  it('does not let removing an old handler remove the one that replaced it', async () => {
    const t = await setup();
    const offFirst = t.recorder.on('/hooks/twilio/x', () => ({ status: 201 }));
    t.recorder.on('/hooks/twilio/x', () => ({ status: 202 }));
    offFirst();
    expect((await fetch(`${t.base}/hooks/twilio/x`, { method: 'POST' })).status).toBe(202);
  });

  it('still answers and records when a handler throws, rejects or returns nothing', async () => {
    const t = await setup();
    t.recorder.on('/hooks/openai', () => {
      throw new Error('handler broke');
    });
    t.recorder.on('/twiml/rejects', async () => {
      throw new Error('handler rejected');
    });
    t.recorder.on('/hooks/twilio/nothing', () => undefined);
    expect((await openaiHook(t.base, INCOMING)).status).toBe(200);
    const twiml = await fetch(`${t.base}/twiml/rejects`);
    expect(twiml.status).toBe(200);
    expect(await twiml.text()).toBe(EMPTY_TWIML);
    expect((await fetch(`${t.base}/hooks/twilio/nothing`, { method: 'POST' })).status).toBe(204);
    expect(t.records()).toHaveLength(3);
    expect(t.recorder.hooks()).toHaveLength(3);
    expect(t.logs.join('\n')).toContain('handler broke');
    expect(t.logs.join('\n')).toContain('handler rejected');
  });

  it('resolves next() with the first later webhook that matches, and only that one', async () => {
    const t = await setup();
    await fetch(`${t.base}/hooks/twilio/call-status`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'CallStatus=completed',
    });
    const waiting = t.recorder.next((hook) => hook.params.CallStatus === 'completed', 1000, 'completed callback');
    const other = t.recorder.next((hook) => hook.path === '/hooks/twilio/amd', 1000, 'AMD callback');
    await fetch(`${t.base}/hooks/twilio/call-status`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'CallStatus=ringing',
    });
    await fetch(`${t.base}/hooks/twilio/call-status?n=2`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'CallStatus=completed',
    });
    const hook = await waiting;
    // Not the one that arrived before next() was called.
    expect(hook.params.n).toBe('2');
    await fetch(`${t.base}/hooks/twilio/amd`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'AnsweredBy=human',
    });
    expect((await other).params.AnsweredBy).toBe('human');
  });

  it('rejects next() after its timeout, saying what never arrived', async () => {
    const t = await setup();
    const started = Date.now();
    await expect(t.recorder.next(() => false, 40, 'AMD callback')).rejects.toThrow('No AMD callback arrived within');
    expect(Date.now() - started).toBeLessThan(900);
    // A webhook after the timeout finds no stale waiter to trip over.
    expect((await fetch(`${t.base}/hooks/twilio/amd`, { method: 'POST' })).status).toBe(204);
  });

  it('takes a large body whole', async () => {
    const t = await setup();
    const big = JSON.stringify({ type: 'big', filler: 'words and spaces '.repeat(40_000) });
    expect(big.length).toBeGreaterThan(600_000);
    expect((await openaiHook(t.base, big)).status).toBe(200);
    const [hook] = t.recorder.hooks();
    expect(hook?.body.length).toBe(big.length);
    expect(hook?.verified).toBe(true);
    const [record] = t.records();
    expect(record?.kind === 'webhook' && record.request.body?.length).toBe(big.length);
  });

  it('answers 413 to a body over 1 MB, notes it, and neither records it nor passes it to a handler', async () => {
    const { recorder, base, records, logs } = await setup();
    expect(MAX_BODY_BYTES).toBe(1_048_576);
    let handled = 0;
    recorder.on('/hooks/twilio/big', () => {
      handled += 1;
      return { status: 200 };
    });
    const post = (path: string, body: string) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    // One byte over, with its length declared.
    const over = await post('/hooks/twilio/big?secret=1', `a=${'x'.repeat(MAX_BODY_BYTES - 1)}`);
    expect(over.status).toBe(413);
    await over.text();
    // The same without a declared length (chunked): the bytes are counted as they come.
    const streamed = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/hooks/openai`, { method: 'POST' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      for (let i = 0; i < 20; i += 1) req.write('y'.repeat(65_536));
      req.end();
    });
    expect(streamed).toBe(413);
    expect(handled).toBe(0);
    expect(recorder.hooks()).toEqual([]);
    const written = records();
    expect(written.map((record) => record.kind)).toEqual(['note', 'note']);
    const note = written[0]?.kind === 'note' ? written[0].text : '';
    expect(note).toContain('POST request to /hooks/twilio/big');
    expect(note).toContain('1048576 bytes');
    expect(note).toContain('413');
    expect(note).not.toContain('secret');
    expect(logs.join('\n')).toContain('-> 413');
    // A body of exactly the limit is taken, and the recorder goes on working.
    const exact = await post('/hooks/twilio/big', `a=${'x'.repeat(MAX_BODY_BYTES - 2)}`);
    expect(exact.status).toBe(200);
    expect(handled).toBe(1);
    expect(records().map((record) => record.kind)).toEqual(['note', 'note', 'webhook']);
  });

  it('keeps concurrent requests apart: each record holds its own request and answer', async () => {
    const t = await setup();
    t.recorder.on('/hooks/twilio/slow', async (hook) => {
      // The earlier a request, the later its answer.
      await new Promise((resolve) => setTimeout(resolve, 30 - Number(hook.params.n) * 2));
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: `answer-${hook.params.n}` };
    });
    const answers = await Promise.all(
      Array.from({ length: 12 }, async (_, n) => {
        const res = await fetch(`${t.base}/hooks/twilio/slow?n=${n}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: `Body=request-${n}`,
        });
        return res.text();
      }),
    );
    expect(answers).toEqual(Array.from({ length: 12 }, (_, n) => `answer-${n}`));
    const records = t.records();
    expect(records).toHaveLength(12);
    expect(records.map((r) => r.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    const seen = new Set<string>();
    for (const record of records) {
      if (record.kind !== 'webhook') throw new Error('kind');
      const n = new URL(record.request.url).searchParams.get('n');
      expect(record.request.body).toBe(`Body=request-${n}`);
      expect(record.response.body).toBe(`answer-${n}`);
      seen.add(n ?? '');
    }
    expect(seen.size).toBe(12);
    expect(t.recorder.hooks()).toHaveLength(12);
  });

  it('really closes: the port refuses connections afterwards, and can be taken again', async () => {
    const t = await setup();
    const { port } = t.recorder;
    // A kept-alive connection must not hold the close back.
    await (await fetch(`${t.base}/healthz`)).text();
    await t.recorder.close();
    await expect(fetch(`${t.base}/healthz`)).rejects.toThrow();
    const again = await setup({ port });
    expect(again.recorder.port).toBe(port);
  });

  it('fails to start on a port that is taken', async () => {
    const t = await setup();
    await expect(setup({ port: t.recorder.port })).rejects.toThrow();
  });
});
