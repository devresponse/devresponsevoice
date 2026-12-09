// The code the embedders share. Each embedder's own tests run it against its vendor's fake; these
// cover its rules once, with answers made up here.

import { EMBEDDING_DIMENSIONS, type VendorError } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { batches, type Fetch, field, requestJson, unitVector, wordsOf } from '../src/index.ts';

const URL_ = 'https://api.vendor.test/v1/embeddings';

function call(
  fetch: Fetch,
  options: { timeoutMs?: number; classify?: Parameters<typeof requestJson>[0]['classify'] } = {},
) {
  return requestJson({
    adapter: 'test',
    fetch,
    timeoutMs: options.timeoutMs ?? 200,
    method: 'POST',
    url: URL_,
    headers: { authorization: 'Bearer test-key' },
    body: { input: ['a'] },
    classify: options.classify ?? (() => null),
  });
}

const failureOf = async (promise: Promise<unknown>): Promise<VendorError> =>
  (await promise.then(
    () => null,
    (error: unknown) => error,
  )) as VendorError;

/** Requests held while an answer hangs: Node lets an unreferenced Request's signal go. */
const held = new Set<Request>();

describe('requestJson', () => {
  it('sends JSON with its headers and returns the parsed answer', async () => {
    let seen: Request | undefined;
    const answer = await call(async (request) => {
      seen = request;
      return new Response('{"ok":true}', { status: 200 });
    });
    expect(answer).toEqual({ ok: true });
    expect(seen?.headers.get('content-type')).toBe('application/json');
    expect(seen?.headers.get('authorization')).toBe('Bearer test-key');
    expect(await seen?.json()).toEqual({ input: ['a'] });
  });

  it('maps a failed status to its kind, naming the adapter, with Retry-After', async () => {
    for (const [status, kind] of [
      [401, 'auth'],
      [402, 'quota'],
      [404, 'not_found'],
      [429, 'rate_limited'],
      [400, 'invalid_request'],
      [503, 'unavailable'],
    ] as const) {
      const failure = await failureOf(
        call(async () => new Response('{}', { status, headers: { 'retry-after': '2' } })),
      );
      expect({ name: failure.name, kind: failure.kind, adapter: failure.adapter, status: failure.status }).toEqual({
        name: 'VendorError',
        kind,
        adapter: 'test',
        status,
      });
      expect(failure.retryAfterMs).toBe(2000);
    }
  });

  it('lets the adapter read the body first: the meaning decides, not the status (Q194)', async () => {
    const failure = await failureOf(
      call(async () => new Response('{"error":{"code":"insufficient_quota"}}', { status: 429 }), {
        classify: ({ body }) => (field(field(body, 'error'), 'code') === 'insufficient_quota' ? 'quota' : null),
      }),
    );
    expect(failure.kind).toBe('quota');
  });

  it("names the vendor's error code, never its message", async () => {
    const failure = await failureOf(
      call(
        async () =>
          new Response('{"error":{"code":"invalid_api_key","message":"key sk-test-123 refused"}}', { status: 401 }),
      ),
    );
    expect(failure.message).toMatch(/invalid_api_key/);
    expect(failure.message).not.toMatch(/sk-test-123/);
  });

  it('fails as timeout when no answer comes in time', async () => {
    const failure = await failureOf(
      call(
        (request) =>
          new Promise<Response>((_, reject) => {
            held.add(request);
            request.signal.addEventListener('abort', () => {
              held.delete(request);
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }),
        { timeoutMs: 50 },
      ),
    );
    expect(failure.kind).toBe('timeout');
  });

  it('fails as unavailable when the request fails before an answer, or the answer is not JSON', async () => {
    expect((await failureOf(call(async () => Promise.reject(new TypeError('fetch failed'))))).kind).toBe('unavailable');
    expect((await failureOf(call(async () => new Response('<html>', { status: 200 })))).kind).toBe('unavailable');
  });
});

describe('batches', () => {
  it('keeps the order and splits by count and by characters, a long text going alone', () => {
    expect(batches(['a', 'b', 'c', 'd', 'e'], 2, 100)).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
    expect(batches(['aaaa', 'bb', 'cc', 'dddddddd', 'e'], 10, 5)).toEqual([
      ['aaaa'],
      ['bb', 'cc'],
      ['dddddddd'],
      ['e'],
    ]);
    expect(batches([], 10, 10)).toEqual([]);
  });
});

describe('unitVector', () => {
  it('scales a vector to unit length (Q82)', () => {
    const vector = unitVector(new Array(EMBEDDING_DIMENSIONS).fill(2), 'test');
    expect(Math.hypot(...vector)).toBeCloseTo(1, 9);
  });

  it('refuses a vector of the wrong length, with a value that is not a number, or all zeros, as unavailable', () => {
    for (const value of [
      [1, 2],
      [...new Array(EMBEDDING_DIMENSIONS - 1).fill(1), 'x'],
      new Array(EMBEDDING_DIMENSIONS).fill(0),
      null,
    ]) {
      let kind: string | null = null;
      try {
        unitVector(value, 'test');
      } catch (error) {
        kind = (error as VendorError).kind;
      }
      expect(kind).toBe('unavailable');
    }
  });
});

describe('wordsOf', () => {
  it('collects every string of an error body, lower-cased', () => {
    expect(wordsOf({ detail: 'Add a Payment Method', nested: [{ m: 'Billing' }], n: 1 })).toBe(
      'add a payment method billing',
    );
  });
});
