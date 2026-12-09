// The S3 store against the shared HTTP-level fake of the S3 API, which checks every request's AWS
// signature: blobStoreContract with every feature, and the store's own settings and URLs. The
// behaviour it shares with the R2 store is tested once, in packages/adapters/s3-api.
// No real bucket or key is used: these are made-up test values.

import { FakeS3 } from '@devresponse/voice-adapter-s3-api/fake';
import { Secret, VendorError } from '@devresponse/voice-contracts';
import { type BlobStoreDriver, blobStoreContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createS3Store, s3SettingsFromEnv } from '../src/index.ts';

const BUCKET = 'voice-test-files';
const REGION = 'ca-central-1';
const BUCKET_URL = `https://${BUCKET}.s3.${REGION}.amazonaws.com/`;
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
  const store = createS3Store({
    bucket: BUCKET,
    region: REGION,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: new Secret(SECRET),
    fetch: vendor.fetch,
    now: clock.now,
    timeoutMs: options.timeoutMs ?? 200,
    listPageSize: PAGE_SIZE,
  });
  return { clock, vendor, store };
}

blobStoreContract('s3 (HTTP fake)', {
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

describe('s3 store', () => {
  it('builds without settings, so a role starts, and fails every call as auth naming them (QUESTIONS.md Q2)', async () => {
    const store = createS3Store(s3SettingsFromEnv({}));
    expect(store.id).toBe('s3');
    const failure = await store.check().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VendorError);
    expect((failure as VendorError).kind).toBe('auth');
    expect((failure as VendorError).message).toMatch(/S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/);
    expect(await store.signGet('a', 60).catch((error: unknown) => (error as VendorError).kind)).toBe('auth');
  });

  it('reads its settings from S3_* with ca-central-1 as the default region', () => {
    const settings = s3SettingsFromEnv({
      S3_BUCKET: BUCKET,
      S3_ACCESS_KEY_ID: ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: SECRET,
    });
    expect(settings.region).toBe('ca-central-1');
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
});
