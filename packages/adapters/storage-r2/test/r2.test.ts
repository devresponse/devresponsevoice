// The R2 store against the shared HTTP-level fake of the S3 API, which checks every request's AWS
// signature: blobStoreContract with every feature, and the store's own settings and URLs. The
// behaviour it shares with the S3 store is tested once, in packages/adapters/s3-api.
// No real bucket or key is used: these are made-up test values.

import { FakeS3 } from '@devresponse/voice-adapter-s3-api/fake';
import { Secret, VendorError } from '@devresponse/voice-contracts';
import { type BlobStoreDriver, blobStoreContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createR2Store, r2DeletionLogSettingsFromEnv, r2SettingsFromEnv } from '../src/index.ts';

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

  it("reads the deletion log's bucket from R2_DELETION_LOG_* in the same account, and names those when they are missing (contracts Q254)", async () => {
    const files = {
      R2_ACCOUNT_ID: ACCOUNT,
      R2_BUCKET: BUCKET,
      R2_ACCESS_KEY_ID: ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: SECRET,
    };
    const unset = await createR2Store(r2DeletionLogSettingsFromEnv(files))
      .check()
      .catch((error: unknown) => error);
    expect((unset as VendorError).kind).toBe('auth');
    expect((unset as VendorError).message).toMatch(
      /R2_DELETION_LOG_BUCKET, R2_DELETION_LOG_ACCESS_KEY_ID, R2_DELETION_LOG_SECRET_ACCESS_KEY/,
    );
    expect((unset as VendorError).message).not.toMatch(/R2_BUCKET|R2_ACCESS_KEY_ID/);

    const settings = r2DeletionLogSettingsFromEnv({
      ...files,
      R2_DELETION_LOG_BUCKET: 'voice-test-deletion-log',
      R2_DELETION_LOG_ACCESS_KEY_ID: 'test-log-access-key-id',
      R2_DELETION_LOG_SECRET_ACCESS_KEY: 'test-log-secret-access-key',
    });
    expect(String(settings.secretAccessKey)).toBe('[secret]');
    const url = new URL(await createR2Store(settings).signGet('deletions/a', 60));
    expect(url.origin + url.pathname).toBe(
      `https://${ACCOUNT}.r2.cloudflarestorage.com/voice-test-deletion-log/deletions/a`,
    );
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^test-log-access-key-id\//);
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

  it('serves both buckets from R2_ENDPOINT when it is set, without an account ID, for a store of your own', async () => {
    const env = {
      R2_ENDPOINT: 'https://files.example.test:8443',
      R2_BUCKET: BUCKET,
      R2_ACCESS_KEY_ID: ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: SECRET,
      R2_DELETION_LOG_BUCKET: 'voice-test-deletion-log',
      R2_DELETION_LOG_ACCESS_KEY_ID: 'test-log-access-key-id',
      R2_DELETION_LOG_SECRET_ACCESS_KEY: 'test-log-secret-access-key',
    };
    const files = new URL(await createR2Store(r2SettingsFromEnv(env)).signPut('a/b', 'text/plain', 60));
    expect(files.origin + files.pathname).toBe(`https://files.example.test:8443/${BUCKET}/a/b`);
    const log = new URL(await createR2Store(r2DeletionLogSettingsFromEnv(env)).signGet('deletions/a', 60));
    expect(log.origin + log.pathname).toBe('https://files.example.test:8443/voice-test-deletion-log/deletions/a');
    // Only an origin: a path would end up in every signed key.
    for (const bad of ['https://files.example.test/x', 'https://files.example.test/', 'files.example.test'])
      expect(() => r2SettingsFromEnv({ ...env, R2_ENDPOINT: bad })).toThrow(/R2_ENDPOINT/);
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
