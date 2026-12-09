// The R2 store against an HTTP-level fake of the S3 API (test/fake-s3.ts), which checks every
// request's AWS signature: blobStoreContract with every feature, and what the suite doesn't cover.
// No real bucket or key is used: these are made-up test values.

import { Secret, VendorError } from '@devresponse/voice-contracts';
import { type BlobStoreDriver, blobStoreContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createR2Store, r2SettingsFromEnv } from '../src/index.ts';
import { FakeS3 } from './fake-s3.ts';

const BUCKET = 'voice-test-files';
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const REGION = 'auto';
const BUCKET_URL = `https://${ACCOUNT}.r2.cloudflarestorage.com/${BUCKET}/`;
const ACCESS_KEY_ID = 'test-access-key-id';
const SECRET = 'test-secret-access-key';
const PAGE_SIZE = 25;

/** A clock the store signs with and the fake checks against, moved by the suite's `clock` feature. */
class ManualClock {
  #ms = Date.parse('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);
  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

function setup(options: { timeoutMs?: number } = {}) {
  const clock = new ManualClock();
  const vendor = new FakeS3({
    bucketUrl: BUCKET_URL,
    bucket: BUCKET,
    region: REGION,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET,
    now: clock.now,
    maxKeys: PAGE_SIZE,
  });
  const store = createR2Store({
    bucket: BUCKET,
    accountId: ACCOUNT,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: new Secret(SECRET),
    fetch: vendor.fetch,
    now: clock.now,
    timeoutMs: options.timeoutMs ?? 200,
    listPageSize: PAGE_SIZE,
  });
  return { clock, vendor, store };
}

blobStoreContract('r2 (HTTP fake)', {
  listPageSize: PAGE_SIZE,
  create: () => {
    const { clock, vendor, store } = setup();
    const driver: BlobStoreDriver = {
      storedDisposition: (key) => vendor.dispositionOf(key),
      uploadThroughSignedUrl: async (url, upload) => {
        const response = await vendor.fetch(
          new Request(url, { method: 'PUT', headers: { 'content-type': upload.contentType }, body: upload.body }),
        );
        return response.status === 200;
      },
      downloadThroughSignedUrl: async (url) => {
        const response = await vendor.fetch(new Request(url));
        if (response.status !== 200) return null;
        return {
          body: new Uint8Array(await response.arrayBuffer()),
          contentType: response.headers.get('content-type') ?? '',
          disposition: response.headers.get('content-disposition') ?? '',
        };
      },
      advanceClock: (seconds) => clock.advance(seconds),
      failNextDeleteOf: (key) => vendor.failNextDeleteOf(key),
      failNext: (kind) => vendor.failNext(kind),
    };
    return { subject: store, driver };
  },
});

describe('r2 store', () => {
  it('builds without settings, so a role starts, and fails every call as auth naming them (QUESTIONS.md Q2)', async () => {
    const store = createR2Store(r2SettingsFromEnv({}));
    expect(store.id).toBe('r2');
    const failure = await store.check().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VendorError);
    expect((failure as VendorError).kind).toBe('auth');
    expect((failure as VendorError).message).toMatch(
      /R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/,
    );
    expect(await store.signGet('a', 60).catch((error: unknown) => (error as VendorError).kind)).toBe('auth');
  });

  it('reads its settings from R2_* and signs for the region auto on the account endpoint', async () => {
    const settings = r2SettingsFromEnv({
      R2_ACCOUNT_ID: ACCOUNT,
      R2_BUCKET: BUCKET,
      R2_ACCESS_KEY_ID: ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: SECRET,
    });
    expect(settings.accountId).toBe(ACCOUNT);
    const url = new URL(await createR2Store(settings).signGet('a/b', 60));
    expect(url.origin + url.pathname).toBe(`${BUCKET_URL}a/b`);
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/\/auto\/s3\/aws4_request$/);
    expect(settings.bucket).toBe(BUCKET);
    expect(String(settings.secretAccessKey)).toBe('[secret]');
  });

  it('signs a PUT URL that names the content type among its signed headers, and a GET URL that asks for an attachment (10.9)', async () => {
    const { store } = setup();
    const put = new URL(await store.signPut('staging/org_a/upl_1', 'application/pdf', 600));
    expect(put.origin + put.pathname).toBe(`${BUCKET_URL}staging/org_a/upl_1`);
    expect(put.searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host');
    expect(put.searchParams.get('X-Amz-Expires')).toBe('600');
    const get = new URL(await store.signGet('orgs/org_a/files/upl_1/original', 300));
    expect(get.searchParams.get('response-content-disposition')).toBe('attachment');
    expect(get.searchParams.get('X-Amz-Expires')).toBe('300');
  });

  it('refuses a signed URL lifetime outside 1 second to 7 days, and an empty or overlong key', async () => {
    const { store } = setup();
    for (const ttl of [0, 604_801, 1.5]) {
      expect(await store.signPut('k', 'text/plain', ttl).catch((error: unknown) => (error as VendorError).kind)).toBe(
        'invalid_request',
      );
    }
    expect(await store.head('').catch((error: unknown) => (error as VendorError).kind)).toBe('invalid_request');
    expect(await store.head('x'.repeat(1025)).catch((error: unknown) => (error as VendorError).kind)).toBe(
      'invalid_request',
    );
  });

  it('is refused as auth when its secret is wrong: the fake checks every signature', async () => {
    const { vendor, clock } = setup();
    const wrong = createR2Store({
      bucket: BUCKET,
      accountId: ACCOUNT,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: new Secret('not-the-secret'),
      fetch: vendor.fetch,
      now: clock.now,
    });
    expect(await wrong.check().catch((error: unknown) => (error as VendorError).kind)).toBe('auth');
    expect(
      await wrong.head('orgs/org_a/files/upl_1/original').catch((error: unknown) => (error as VendorError).kind),
    ).toBe('auth');
  });

  it('reads throttling (503 SlowDown) as rate_limited and an account problem as quota (7.3; Q6, Q194)', async () => {
    const { store } = setup();
    const answer = (status: number, code: string) => async () =>
      new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });
    for (const [status, code, kind] of [
      [503, 'SlowDown', 'rate_limited'],
      [503, 'ServiceUnavailable', 'unavailable'],
      [403, 'AccountProblem', 'quota'],
      [403, 'AllAccessDisabled', 'quota'],
      [403, 'SignatureDoesNotMatch', 'auth'],
      [400, 'InvalidArgument', 'invalid_request'],
    ] as const) {
      const vendorSays = createR2Store({
        accountId: ACCOUNT,
        bucket: BUCKET,
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: new Secret(SECRET),
        fetch: answer(status, code),
      });
      expect(await vendorSays.check().catch((error: unknown) => (error as VendorError).kind)).toBe(kind);
    }
    expect(store.id).toBe('r2');
  });

  it('reads an error that CopyObject reports inside a 200 answer (S3 API reference)', async () => {
    const store = createR2Store({
      accountId: ACCOUNT,
      bucket: BUCKET,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: new Secret(SECRET),
      fetch: async () =>
        new Response('<?xml version="1.0"?><Error><Code>InternalError</Code></Error>', { status: 200 }),
    });
    const failure = await store
      .copy('staging/org_a/upl_1', 'orgs/org_a/files/upl_1/original', {
        contentType: 'application/pdf',
        disposition: 'attachment',
      })
      .catch((error: unknown) => error);
    expect((failure as VendorError).kind).toBe('unavailable');
  });

  it('reports a key that a DeleteObjects answer names neither way as failed, never as deleted (7.7, step 4)', async () => {
    const { store, vendor } = setup();
    await store.put('orgs/org_a/files/upl_1/original', new Blob(['a']).stream());
    await store.put('orgs/org_a/files/upl_1/text.txt', new Blob(['b']).stream());
    const silent = createR2Store({
      bucket: BUCKET,
      accountId: ACCOUNT,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: new Secret(SECRET),
      now: () => new Date('2026-12-09T09:00:00Z'),
      fetch: async (request) => {
        const answer = await vendor.fetch(request);
        if (request.method !== 'POST') return answer;
        return new Response('<?xml version="1.0"?><DeleteResult></DeleteResult>', { status: 200 });
      },
    });
    expect(await silent.deletePrefix('orgs/org_a/files/upl_1/')).toEqual({
      deleted: 0,
      failedKeys: ['orgs/org_a/files/upl_1/original', 'orgs/org_a/files/upl_1/text.txt'],
    });
  });

  it('lists keys with spaces, plus signs and non-ASCII letters as stored (encoding-type=url)', async () => {
    const { store } = setup();
    const keys = ['orgs/org_a/files/a b+c.txt', 'orgs/org_a/files/résumé.pdf', 'orgs/org_a/files/x&y<z>.md'];
    for (const key of keys) await store.put(key, new Blob([key]).stream(), { contentType: 'text/plain' });
    const listed: string[] = [];
    for await (const entry of store.list('orgs/org_a/')) listed.push(entry.key);
    expect(listed.sort()).toEqual([...keys].sort());
    for (const key of keys) expect(await store.head(key)).toMatchObject({ size: new TextEncoder().encode(key).length });
    expect(await store.deletePrefix('orgs/org_a/')).toEqual({ deleted: 3, failedKeys: [] });
  });

  it('a capped read stops at the cap without reading the rest (7.7)', async () => {
    const { store } = setup();
    const big = new Uint8Array(100_000).map((_, i) => i % 7);
    await store.put('orgs/org_a/files/upl_9/original', new Blob([big]).stream());
    const stream = await store.get('orgs/org_a/files/upl_9/original', 0);
    const reader = stream?.getReader();
    const first = await reader?.read().catch((error: unknown) => error);
    expect((first as Error).name).toBe('BlobTooLargeError');
  });
});
