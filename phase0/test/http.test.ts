import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { FixtureWriter, readFixture, TRAFFIC_FILE } from '../src/fixture.ts';
import { type Fetch, field, num, str, vendorFetch } from '../src/http.ts';
import { Redactor } from '../src/redact.ts';

const SECRET = 'http-test-bearer-secret-0001';

interface Seen {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string | undefined;
  signal: AbortSignal | null | undefined;
}

function setup(answer: (seen: Seen) => Response | Promise<Response>) {
  const dir = mkdtempSync(join(tmpdir(), 'phase0-http-'));
  const writer = new FixtureWriter(dir, new Redactor({ secrets: { KEY: SECRET } }));
  const seen: Seen[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Seen = {
      url: String(input),
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal,
    };
    seen.push(call);
    return answer(call);
  }) as Fetch;
  const file = join(dir, TRAFFIC_FILE);
  return { writer, seen, fetchImpl, file, raw: () => readFileSync(file, 'utf8') };
}

describe('vendorFetch', () => {
  it('sends the Authorization header and never writes it', async () => {
    const t = setup(() =>
      Response.json({ ok: true, echoed: `Bearer ${SECRET}` }, { status: 201, headers: { 'X-Request-Id': 'req_1' } }),
    );
    const res = await vendorFetch(
      t.writer,
      {
        vendor: 'openai',
        method: 'POST',
        url: 'https://api.example.test/v1/things?x=1',
        authorization: `Bearer ${SECRET}`,
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
      },
      t.fetchImpl,
    );
    expect(t.seen).toHaveLength(1);
    expect(t.seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(t.seen[0]?.headers['content-type']).toBe('application/json');
    expect(t.seen[0]?.method).toBe('POST');
    expect(t.seen[0]?.body).toBe('{"a":1}');
    expect(t.seen[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(res.status).toBe(201);
    expect(res.ok).toBe(true);
    expect(res.json).toEqual({ ok: true, echoed: `Bearer ${SECRET}` });
    expect(res.headers['x-request-id']).toBe('req_1');
    expect(res.bytes).toBeNull();

    expect(t.raw()).not.toContain(SECRET);
    const [record] = readFixture(t.file);
    if (record?.kind !== 'rest') throw new Error('kind');
    expect(record.vendor).toBe('openai');
    expect(record.request).toEqual({
      method: 'POST',
      url: 'https://api.example.test/v1/things?x=1',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
    });
    expect(record.response?.status).toBe(201);
    expect(JSON.parse(record.response?.body ?? '')).toEqual({ ok: true, echoed: 'Bearer <redacted:KEY>' });
  });

  it('does not write an Authorization header the caller put among the other headers', async () => {
    const t = setup(() => new Response(null, { status: 204 }));
    await vendorFetch(
      t.writer,
      {
        vendor: 'twilio',
        method: 'DELETE',
        url: 'https://api.example.test/x',
        authorization: 'Basic abc',
        headers: { Authorization: 'Basic never-registered-credential' },
      },
      t.fetchImpl,
    );
    expect(t.raw()).not.toContain('never-registered-credential');
  });

  it('returns a refusal as an answer, with its status and error text, and records it', async () => {
    const t = setup(
      () =>
        new Response('{"error":{"message":"No such trunk","code":"not_found"}}', {
          status: 404,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const res = await vendorFetch(
      t.writer,
      { vendor: 'openai', method: 'GET', url: 'https://api.example.test/x', authorization: 'Bearer k' },
      t.fetchImpl,
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    expect(str(res.json, 'error', 'message')).toBe('No such trunk');
    const [record] = readFixture(t.file);
    expect(record?.kind === 'rest' && record.response?.status).toBe(404);
  });

  it('gives null JSON for an empty body and for a body that is not JSON', async () => {
    const empty = setup(() => new Response(null, { status: 200 }));
    const a = await vendorFetch(
      empty.writer,
      { vendor: 'openai', method: 'POST', url: 'https://api.example.test/x', authorization: 'Bearer k' },
      empty.fetchImpl,
    );
    expect(a.text).toBe('');
    expect(a.json).toBeNull();
    const [first] = readFixture(empty.file);
    expect(first?.kind === 'rest' && first.response?.body).toBeNull();
    expect(first?.kind === 'rest' && first.request.body).toBeNull();

    const html = setup(() => new Response('<html>Bad gateway</html>', { status: 502 }));
    const b = await vendorFetch(
      html.writer,
      { vendor: 'openai', method: 'POST', url: 'https://api.example.test/x', authorization: 'Bearer k' },
      html.fetchImpl,
    );
    expect(b.text).toBe('<html>Bad gateway</html>');
    expect(b.json).toBeNull();
    expect(b.status).toBe(502);
  });

  it('records a network error, without the secret, and throws naming the method and path only', async () => {
    const t = setup(() => {
      throw new TypeError(`connect ECONNREFUSED while sending Bearer ${SECRET}`);
    });
    let message = '';
    try {
      await vendorFetch(
        t.writer,
        {
          vendor: 'twilio',
          method: 'POST',
          url: 'https://api.example.test/v1/Calls.json?To=%2B14155550100',
          authorization: `Bearer ${SECRET}`,
          body: 'a=1',
        },
        t.fetchImpl,
      );
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('POST /v1/Calls.json failed: TypeError: connect ECONNREFUSED');
    expect(message).not.toContain('api.example.test');
    expect(t.seen).toHaveLength(1);
    const [record] = readFixture(t.file);
    if (record?.kind !== 'rest') throw new Error('kind');
    expect(record.response).toBeNull();
    expect(record.error).toContain('TypeError: connect ECONNREFUSED');
    expect(record.request.body).toBe('a=1');
    expect(t.raw()).not.toContain(SECRET);
  });

  it('gives up after the timeout, records it and throws', async () => {
    const t = setup(
      (seen) =>
        new Promise<Response>((_resolve, reject) => {
          seen.signal?.addEventListener('abort', () => reject(seen.signal?.reason));
        }),
    );
    const started = Date.now();
    await expect(
      vendorFetch(
        t.writer,
        {
          vendor: 'openai',
          method: 'GET',
          url: 'https://api.example.test/slow',
          authorization: 'Bearer k',
          timeoutMs: 30,
        },
        t.fetchImpl,
      ),
    ).rejects.toThrow('GET /slow failed');
    expect(Date.now() - started).toBeLessThan(900);
    const [record] = readFixture(t.file);
    expect(record?.kind === 'rest' && record.response).toBeNull();
  });

  it('reads a binary body as bytes and records only its size', async () => {
    const wav = new Uint8Array(5000).map((_, i) => (i * 7) % 251);
    const t = setup(() => new Response(wav, { status: 200, headers: { 'content-type': 'audio/wav' } }));
    const res = await vendorFetch(
      t.writer,
      {
        vendor: 'openai',
        method: 'GET',
        url: 'https://api.example.test/content',
        authorization: 'Bearer k',
        binary: true,
      },
      t.fetchImpl,
    );
    expect(res.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(res.bytes ?? []).equals(Buffer.from(wav))).toBe(true);
    expect(res.text).toBe('<binary:5000 bytes>');
    expect(res.json).toBeNull();
    const [record] = readFixture(t.file);
    expect(record?.kind === 'rest' && record.response?.body).toBe('<binary:5000 bytes>');
    expect(t.raw().length).toBeLessThan(1000);
  });

  it('reads a refused binary request as text, so the error can be reported', async () => {
    const t = setup(() => Response.json({ error: { code: 'not_stored', message: 'Nothing stored' } }, { status: 404 }));
    const res = await vendorFetch(
      t.writer,
      {
        vendor: 'openai',
        method: 'GET',
        url: 'https://api.example.test/content',
        authorization: 'Bearer k',
        binary: true,
      },
      t.fetchImpl,
    );
    expect(res.bytes).toBeNull();
    expect(str(res.json, 'error', 'code')).toBe('not_stored');
  });
});

describe('field, str and num', () => {
  const value = { a: { b: [{ c: 'x' }], n: 0, s: '', z: null, t: true }, list: ['p', 2] };

  it('walk a path and give undefined for anything that is not there', () => {
    expect(field(value)).toBe(value);
    expect(field(value, 'a', 'n')).toBe(0);
    expect(field(value, 'a', 'b', '0', 'c')).toBe('x');
    expect(field(value, 'a', 'z')).toBeNull();
    expect(field(value, 'a', 'z', 'deeper')).toBeUndefined();
    expect(field(value, 'a', 'missing', 'deeper')).toBeUndefined();
    expect(field(null, 'a')).toBeUndefined();
    expect(field(undefined, 'a')).toBeUndefined();
    expect(field('text', 'length')).toBeUndefined();
    expect(field(7, 'toFixed')).toBeUndefined();
  });

  it('give a value only of the right type, and keep empty strings and zero', () => {
    expect(str(value, 'a', 's')).toBe('');
    expect(str(value, 'a', 'n')).toBeUndefined();
    expect(str(value, 'a', 'z')).toBeUndefined();
    expect(str(value, 'list', '0')).toBe('p');
    expect(num(value, 'a', 'n')).toBe(0);
    expect(num(value, 'a', 's')).toBeUndefined();
    expect(num(value, 'a', 't')).toBeUndefined();
    expect(num(value, 'list', '1')).toBe(2);
    expect(num({ n: '5' }, 'n')).toBeUndefined();
  });
});
