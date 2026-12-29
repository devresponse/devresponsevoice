// The BlobStore contract (10.6; object storage, 7.1): signed uploads and downloads (10.9), capped
// reads for the parser (7.7) and verified deletion (7.7). Both storage adapters pass it (W1-SUPB),
// and so does FakeBlobStore.
//
// The suite uses only the interface and the driver of the subject's vendor side, which does what
// the interface can't express: a browser's transfer through a signed URL, the store's clock, a
// per-key delete failure, the stored Content-Disposition, a failed answer. `options.create()` returns
// a fresh subject and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import { UPLOAD_LIMITS } from '../constants.ts';
import { attachmentDisposition, type BlobStore, BlobTooLargeError } from '../vendors/blob-store.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The optional features of blobStoreContract (SkipOption): `signed-urls`, a browser's transfer
 * through a signed URL (`uploadThroughSignedUrl`, `downloadThroughSignedUrl`); `clock`, a store
 * clock the driver can move, for expiry (`advanceClock`); `delete-errors`, a per-key delete failure
 * (`failNextDeleteOf`); `failures`, injected vendor failures (`failNext`).
 */
export type BlobStoreFeature = 'signed-urls' | 'clock' | 'delete-errors' | 'failures';

/**
 * The store's vendor side, bound to the subject. An adapter implements it over its HTTP-level vendor
 * fake or a sandbox bucket; FakeBlobStore's run implements it over the fake's controls.
 * `storedDisposition` is required. Every other method belongs to a feature: a test that needs a
 * missing one fails, naming it, unless its feature is in `skip`. A method may return a promise, which
 * the suite awaits.
 */
export interface BlobStoreDriver {
  /** The Content-Disposition stored with a key, as a HEAD request shows it, or null. */
  storedDisposition(key: string): Awaitable<string | null>;
  /**
   * A browser's PUT of `body` through a URL from `signPut`, sending `contentType` (10.9, step 3).
   * Whether the store accepted it (`signed-urls`).
   */
  uploadThroughSignedUrl?(url: string, upload: { body: Uint8Array; contentType: string }): Awaitable<boolean>;
  /**
   * A browser's GET through a URL from `signGet` (10.9, downloads): the body, and the type and
   * Content-Disposition it was served with, or null when the store refused it (`signed-urls`).
   */
  downloadThroughSignedUrl?(
    url: string,
  ): Awaitable<{ body: Uint8Array; contentType: string; disposition: string } | null>;
  /** Moves the store's clock forward, for signed-URL expiry (`clock`). Its result is not used. */
  advanceClock?(seconds: number): unknown;
  /**
   * Makes the next delete of `key` by `deletePrefix` fail the way R2 reports a per-key error inside
   * a 200 answer (7.7, deletion step 4; `delete-errors`). Its result is not used.
   */
  failNextDeleteOf?(key: string): unknown;
  /**
   * Makes the vendor fail the subject's next request, whatever it is, in the way `kind` names: 503 for
   * `unavailable`; no answer in time for `timeout`; for `quota`, an exhausted quota or credit in the
   * form the vendor sends it (such as a 402, a 429 whose body names the quota as OpenAI's
   * `insufficient_quota` does, or another status whose body says so; Q6, Q194); a plain 429 for
   * `rate_limited`; 401 or 403 for `auth` (`failures`). Its result is not used.
   */
  failNext?(kind: VendorFailureKind): unknown;
}

/** How blobStoreContract reaches the store under test, and the features it can't support. */
export interface BlobStoreContractOptions extends SkipOption<BlobStoreFeature> {
  /**
   * A fresh store and its driver for every test; `dispose` runs after the test. Every key a test
   * writes is new, under `keyPrefix`.
   */
  create: CreateInstance<BlobStore, BlobStoreDriver>;
  /** The most keys one list request returns, to test listing across pages. Default 1,000, as on S3 and R2. */
  listPageSize?: number;
  /** The prefix of every key the suite writes, to keep runs on a shared bucket apart. Default: one per run. */
  keyPrefix?: string;
  /** Milliseconds allowed per test, for runs against a live bucket. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<BlobStore, BlobStoreDriver>;

/**
 * The failures a vendor causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one (Q6): an adapter that reports a vendor's exhausted
 * quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);
/** The lifetime the API signs an upload URL with (10.9, step 2). */
const UPLOAD_TTL_SECONDS = UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS;
/** The lifetime the API signs a download URL with: a recording's or a document's file (10.4; 10.9, downloads). */
const DOWNLOAD_TTL_SECONDS = UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS;

const utf8 = new TextEncoder();
const PDF = utf8.encode('%PDF-1.7 a price list: teeth cleaning, 120 dollars');
const LATER = utf8.encode('%PDF-1.7 written through the upload URL after completion');

export function blobStoreContract(name: string, options: BlobStoreContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: BlobStoreFeature[]
  ): void => {
    const skipped = features.find((feature) => options.skip?.includes(feature) === true) ?? null;
    testOrSkip(
      options.skip,
      skipped,
      title,
      async () => {
        const instances: Instance[] = [];
        try {
          await body(async () => {
            const instance = await options.create();
            instances.push(instance);
            return instance;
          });
        } finally {
          for (const instance of instances.reverse()) await instance.dispose?.();
        }
      },
      timeout,
    );
  };
  const pageSize = options.listPageSize ?? 1000;
  const runPrefix = options.keyPrefix ?? `contract-${Date.now().toString(36)}/`;
  let prefixes = 0;
  /** A prefix of the run's own, new on every call. */
  const fresh = (): string => {
    prefixes += 1;
    return `${runPrefix}t${prefixes}/`;
  };

  describe(`BlobStore contract: ${name}`, () => {
    test('has the id r2 or s3 (7.1)', async (create) => {
      const { subject } = await create();
      expect(['r2', 's3']).toContain(subject.id);
    });

    test('put then head shows the size and the content type (10.6)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_1/original`;
      await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
      expect(await store.head(key)).toMatchObject({ size: PDF.length, contentType: 'application/pdf' });
    });

    test('put then get returns the same bytes (10.6)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_1/original`;
      await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
      expect(await read(store, key)).toEqual({ bytes: PDF, error: null });
    });

    test('put without a content type still stores the object (10.6; Q10)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_1/text.txt`;
      await store.put(key, streamOf(PDF));
      const head = await store.head(key);
      expect(head?.size).toBe(PDF.length);
      expect(typeof head?.contentType).toBe('string');
    });

    test('put replaces the object at the same key (10.6)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_1/text.txt`;
      await store.put(key, streamOf(PDF), { contentType: 'text/plain' });
      await store.put(key, streamOf(LATER), { contentType: 'text/markdown' });
      expect(await read(store, key)).toEqual({ bytes: LATER, error: null });
      expect(await store.head(key)).toMatchObject({ size: LATER.length, contentType: 'text/markdown' });
    });

    test('get and head of a missing key return null, with or without maxBytes (10.6)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_404/original`;
      expect(await store.get(key)).toBeNull();
      expect(await store.get(key, 1000)).toBeNull();
      expect(await store.head(key)).toBeNull();
    });

    test('a put whose body fails stores nothing (10.6)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}staging/org_a/upl_1`;
      const failing = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(PDF.slice(0, 8));
          controller.error(new Error('the connection dropped'));
        },
      });
      expect(await rejection(store.put(key, failing, { contentType: 'application/pdf' }))).not.toBeNull();
      expect(await store.head(key)).toBeNull();
    });

    test('get with maxBytes reads an object of at most that size whole (7.7, "Parser service"; Q14)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_1/original`;
      await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
      expect(await read(store, key, PDF.length)).toEqual({ bytes: PDF, error: null });
      expect(await read(store, key, PDF.length + 1000)).toEqual({ bytes: PDF, error: null });
    });

    test('get with maxBytes ends a larger object with a BlobTooLargeError, after at most maxBytes of its bytes (7.7; Q14)', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      const oneOver = `${base}orgs/org_a/files/upl_1/original`;
      const large = `${base}orgs/org_a/files/upl_2/original`;
      const big = new Uint8Array(200_000).map((_, i) => i % 251);
      await store.put(oneOver, streamOf(PDF), { contentType: 'application/pdf' });
      await store.put(large, streamOf(big), { contentType: 'text/plain' });
      for (const [key, whole, cap] of [
        [oneOver, PDF, PDF.length - 1],
        [large, big, 1000],
      ] as const) {
        const result = await read(store, key, cap);
        expect(result?.bytes.length).toBeLessThanOrEqual(cap);
        expect(result?.bytes).toEqual(whole.slice(0, result?.bytes.length ?? 0));
        expect(described(result?.error)).toEqual({ name: 'BlobTooLargeError', maxBytes: cap, shared: true });
      }
    });

    test('copy then head shows the checked content type (10.9, step 4)', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      const staging = `${base}staging/org_a/upl_1`;
      const final = `${base}orgs/org_a/files/upl_1/original`;
      await store.put(staging, streamOf(PDF), { contentType: 'application/octet-stream' });
      await store.copy(staging, final, { contentType: 'application/pdf', disposition: 'attachment' });
      expect(await store.head(final)).toMatchObject({ size: PDF.length, contentType: 'application/pdf' });
      expect(await read(store, final)).toEqual({ bytes: PDF, error: null });
    });

    test('copy leaves the source, for the API to delete (10.9, step 4)', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      const staging = `${base}staging/org_a/upl_1`;
      await store.put(staging, streamOf(PDF), { contentType: 'application/pdf' });
      await store.copy(staging, `${base}orgs/org_a/files/upl_1/original`, {
        contentType: 'application/pdf',
        disposition: 'attachment',
      });
      expect(await store.head(staging)).toMatchObject({ size: PDF.length });
    });

    test('copy stores the object to be served as an attachment (10.9, step 4)', async (create) => {
      const { subject: store, driver } = await create();
      const base = fresh();
      const staging = `${base}staging/org_a/upl_1`;
      const final = `${base}orgs/org_a/files/upl_1/original`;
      await store.put(staging, streamOf(PDF), { contentType: 'application/pdf' });
      await store.copy(staging, final, { contentType: 'application/pdf', disposition: 'attachment' });
      expect(await driver.storedDisposition(final)).toMatch(/^attachment/);
    });

    test('copy of a missing key fails as not_found (10.9, step 4)', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      const copied = store.copy(`${base}staging/org_a/upl_404`, `${base}orgs/org_a/files/upl_404/original`, {
        contentType: 'application/pdf',
        disposition: 'attachment',
      });
      expect(await rejection(copied)).toEqual({ name: 'VendorError', kind: 'not_found', adapter: store.id });
    });

    test('delete removes one object and leaves the keys that start with its key (10.9, step 4; Q14)', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      const staging = `${base}staging/org_a/upl_1`;
      await putText(store, staging);
      await putText(store, `${base}staging/org_a/upl_10`);
      await putText(store, `${staging}/part`);
      expect(await store.delete(staging)).toBeUndefined();
      expect(await store.head(staging)).toBeNull();
      expect(await store.head(`${base}staging/org_a/upl_10`)).not.toBeNull();
      expect(await store.head(`${staging}/part`)).not.toBeNull();
    });

    test('delete of a missing key resolves, so it is safe to run twice (10.9, step 4; Q14)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}staging/org_a/upl_1`;
      await putText(store, key);
      await store.delete(key);
      expect(await store.delete(key)).toBeUndefined();
      expect(await store.delete(`${fresh()}staging/org_a/upl_404`)).toBeUndefined();
    });

    test('deletePrefix deletes every key under the prefix and counts them (7.7, deletion step 4)', async (create) => {
      const { subject: store } = await create();
      const files = `${fresh()}orgs/org_a/files/upl_1/`;
      for (const file of ['original', 'text.txt', 'ocr/page-1.json']) await putText(store, `${files}${file}`);
      expect(await store.deletePrefix(files)).toEqual({ deleted: 3, failedKeys: [] });
    });

    test('deletePrefix leaves keys outside the prefix, even those that start with the same characters (7.7)', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      await putText(store, `${base}orgs/org_a/files/upl_1/original`);
      await putText(store, `${base}orgs/org_a/files/upl_10/original`);
      await putText(store, `${base}orgs/org_b/files/upl_1/original`);
      await store.deletePrefix(`${base}orgs/org_a/files/upl_1/`);
      expect(await store.head(`${base}orgs/org_a/files/upl_10/original`)).not.toBeNull();
      expect(await store.head(`${base}orgs/org_b/files/upl_1/original`)).not.toBeNull();
    });

    test('after deletePrefix, list is empty and every key is gone (7.7, deletion step 4)', async (create) => {
      const { subject: store } = await create();
      const files = `${fresh()}orgs/org_a/files/upl_1/`;
      for (const file of ['original', 'text.txt']) await putText(store, `${files}${file}`);
      await store.deletePrefix(files);
      expect(await collect(store.list(files))).toEqual([]);
      expect(await store.head(`${files}original`)).toBeNull();
      expect(await store.get(`${files}text.txt`)).toBeNull();
    });

    test('deletePrefix is safe to run twice (7.7, "Every step can safely run twice")', async (create) => {
      const { subject: store } = await create();
      const files = `${fresh()}orgs/org_a/files/upl_1/`;
      await putText(store, `${files}original`);
      await store.deletePrefix(files);
      expect(await store.deletePrefix(files)).toEqual({ deleted: 0, failedKeys: [] });
    });

    test(
      'deletePrefix reports a key whose delete failed, and leaves it listed (7.7, deletion step 4)',
      async (create) => {
        const { subject: store, driver } = await create();
        const failNextDeleteOf = driverMethod(driver, 'failNextDeleteOf');
        const files = `${fresh()}orgs/org_a/files/upl_1/`;
        for (const file of ['original', 'text.txt']) await putText(store, `${files}${file}`);
        await failNextDeleteOf(`${files}text.txt`);
        expect(await store.deletePrefix(files)).toEqual({ deleted: 1, failedKeys: [`${files}text.txt`] });
        expect((await collect(store.list(files))).map((entry) => entry.key)).toEqual([`${files}text.txt`]);
        expect(await store.deletePrefix(files)).toEqual({ deleted: 1, failedKeys: [] });
        expect(await collect(store.list(files))).toEqual([]);
      },
      'delete-errors',
    );

    test('deletePrefix refuses an empty prefix, which would name every key (7.7)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}orgs/org_a/files/upl_1/original`;
      await putText(store, key);
      expect(await rejection(store.deletePrefix(''))).toEqual({
        name: 'VendorError',
        kind: 'invalid_request',
        adapter: store.id,
      });
      expect(await store.head(key)).not.toBeNull();
    });

    test('list yields every key under the prefix in key order, with its size and time (7.7, "Orphans")', async (create) => {
      const { subject: store } = await create();
      const base = fresh();
      const sizes = new Map([
        [`${base}orgs/org_a/files/upl_2/original`, 3],
        [`${base}orgs/org_a/files/upl_1/text.txt`, 5],
        [`${base}orgs/org_a/files/upl_1/original`, 8],
      ]);
      for (const [key, size] of sizes) await store.put(key, streamOf(new Uint8Array(size)));
      await putText(store, `${base}orgs/org_b/files/upl_3/original`);
      const listed = await collect(store.list(`${base}orgs/org_a/`));
      expect(listed.map((entry) => entry.key)).toEqual([...sizes.keys()].sort());
      for (const entry of listed) {
        expect(entry.size).toBe(sizes.get(entry.key));
        expect(entry.at).toBeInstanceOf(Date);
        expect(Number.isNaN(entry.at.getTime())).toBe(false);
      }
    });

    test('list yields nothing under a prefix with no keys (7.7, "Orphans")', async (create) => {
      const { subject: store } = await create();
      expect(await collect(store.list(`${fresh()}orgs/org_nobody/`))).toEqual([]);
    });

    test(`list yields every key past one page of ${pageSize} (7.7, "Orphans")`, async (create) => {
      const { subject: store } = await create();
      const prefix = `${fresh()}orgs/org_a/files/`;
      const keys = Array.from(
        { length: pageSize + 1 },
        (_, i) => `${prefix}upl_${String(i).padStart(6, '0')}/original`,
      );
      for (let i = 0; i < keys.length; i += 50) {
        await Promise.all(keys.slice(i, i + 50).map((key) => store.put(key, streamOf(new Uint8Array(1)))));
      }
      expect((await collect(store.list(prefix))).map((entry) => entry.key)).toEqual(keys);
    });

    test('signPut and signGet return absolute URLs (10.9)', async (create) => {
      const { subject: store } = await create();
      const key = `${fresh()}staging/org_a/upl_1`;
      expect(new URL(await store.signPut(key, 'application/pdf', UPLOAD_TTL_SECONDS)).protocol).toMatch(/^https?:$/);
      expect(new URL(await store.signGet(key, DOWNLOAD_TTL_SECONDS)).protocol).toMatch(/^https?:$/);
    });

    test(
      'an upload through a signed PUT URL stores the body with the signed type (10.9, step 3)',
      async (create) => {
        const { subject: store, driver } = await create();
        const upload = driverMethod(driver, 'uploadThroughSignedUrl');
        const key = `${fresh()}staging/org_a/upl_1`;
        const url = await store.signPut(key, 'application/pdf', UPLOAD_TTL_SECONDS);
        expect(await upload(url, { body: PDF, contentType: 'application/pdf' })).toBe(true);
        expect(await store.head(key)).toMatchObject({ size: PDF.length, contentType: 'application/pdf' });
        expect(await read(store, key)).toEqual({ bytes: PDF, error: null });
      },
      'signed-urls',
    );

    test(
      'a signed PUT URL refuses another content type (10.9, step 2)',
      async (create) => {
        const { subject: store, driver } = await create();
        const upload = driverMethod(driver, 'uploadThroughSignedUrl');
        const key = `${fresh()}staging/org_a/upl_1`;
        const url = await store.signPut(key, 'application/pdf', UPLOAD_TTL_SECONDS);
        expect(await upload(url, { body: PDF, contentType: 'text/html' })).toBe(false);
        expect(await store.head(key)).toBeNull();
      },
      'signed-urls',
    );

    test(
      'a signed PUT URL writes only its own key (10.9, step 2)',
      async (create) => {
        const { subject: store, driver } = await create();
        const upload = driverMethod(driver, 'uploadThroughSignedUrl');
        const base = fresh();
        const signed = `${base}staging/org_a/upl_1`;
        const other = `${base}staging/org_a/upl_2`;
        const url = await store.signPut(signed, 'application/pdf', UPLOAD_TTL_SECONDS);
        const retargeted = url.split('upl_1').join('upl_2');
        expect(retargeted).not.toBe(url);
        expect(await upload(retargeted, { body: PDF, contentType: 'application/pdf' })).toBe(false);
        expect(await store.head(other)).toBeNull();
        expect(await store.head(signed)).toBeNull();
      },
      'signed-urls',
    );

    test(
      'a signed PUT URL works until it expires, then refuses an upload (10.9, step 2; 16, "Uploads")',
      async (create) => {
        const { subject: store, driver } = await create();
        const upload = driverMethod(driver, 'uploadThroughSignedUrl');
        const advanceClock = driverMethod(driver, 'advanceClock');
        const key = `${fresh()}staging/org_a/upl_1`;
        const url = await store.signPut(key, 'application/pdf', UPLOAD_TTL_SECONDS);
        await advanceClock(UPLOAD_TTL_SECONDS - 1);
        expect(await upload(url, { body: PDF, contentType: 'application/pdf' })).toBe(true);
        await advanceClock(2);
        expect(await upload(url, { body: LATER, contentType: 'application/pdf' })).toBe(false);
        expect(await read(store, key)).toEqual({ bytes: PDF, error: null });
      },
      'signed-urls',
      'clock',
    );

    test(
      'a write through the upload URL after completion never reaches the checked file (16, "Uploads")',
      async (create) => {
        const { subject: store, driver } = await create();
        const upload = driverMethod(driver, 'uploadThroughSignedUrl');
        const base = fresh();
        const staging = `${base}staging/org_a/upl_1`;
        const final = `${base}orgs/org_a/files/upl_1/original`;
        const url = await store.signPut(staging, 'application/pdf', UPLOAD_TTL_SECONDS);
        expect(await upload(url, { body: PDF, contentType: 'application/pdf' })).toBe(true);
        await store.copy(staging, final, { contentType: 'application/pdf', disposition: 'attachment' });
        await store.delete(staging);
        await upload(url, { body: LATER, contentType: 'application/pdf' });
        expect(await read(store, final)).toEqual({ bytes: PDF, error: null });
        expect(await store.head(final)).toMatchObject({ size: PDF.length, contentType: 'application/pdf' });
      },
      'signed-urls',
    );

    test(
      'a signed GET URL serves the object as an attachment, with its type (10.9, downloads)',
      async (create) => {
        const { subject: store, driver } = await create();
        const download = driverMethod(driver, 'downloadThroughSignedUrl');
        const key = `${fresh()}orgs/org_a/files/upl_1/original`;
        await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
        const served = await download(await store.signGet(key, DOWNLOAD_TTL_SECONDS));
        expect(served === null ? null : new Uint8Array(served.body)).toEqual(PDF);
        expect(served?.contentType).toBe('application/pdf');
        expect(served?.disposition).toMatch(/^attachment/);
      },
      'signed-urls',
    );

    test(
      'a signed GET URL serves the object under the name it is given, whatever is in it (Q279)',
      async (create) => {
        const { subject: store, driver } = await create();
        const download = driverMethod(driver, 'downloadThroughSignedUrl');
        const key = `${fresh()}orgs/org_a/files/upl_1/original`;
        await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
        for (const name of ['plan.pdf', "L'été 100% (à lire) + d*tail.pdf"]) {
          const served = await download(await store.signGet(key, DOWNLOAD_TTL_SECONDS, name));
          expect(served?.disposition).toBe(attachmentDisposition(name));
        }
      },
      'signed-urls',
    );

    test(
      'a signed GET URL works until it expires, then stops working (10.9, downloads)',
      async (create) => {
        const { subject: store, driver } = await create();
        const download = driverMethod(driver, 'downloadThroughSignedUrl');
        const advanceClock = driverMethod(driver, 'advanceClock');
        const key = `${fresh()}orgs/org_a/files/upl_1/original`;
        await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
        const url = await store.signGet(key, DOWNLOAD_TTL_SECONDS);
        await advanceClock(DOWNLOAD_TTL_SECONDS - 1);
        const served = await download(url);
        expect(served === null ? null : new Uint8Array(served.body)).toEqual(PDF);
        await advanceClock(2);
        expect(await download(url)).toBeNull();
      },
      'signed-urls',
      'clock',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (7.3; Q6)`,
        async (create) => {
          const { subject: store, driver } = await create();
          const failNext = driverMethod(driver, 'failNext');
          const key = `${fresh()}orgs/org_a/files/upl_1/original`;
          await failNext(kind);
          expect(await rejection(store.put(key, streamOf(PDF), { contentType: 'application/pdf' }))).toEqual({
            name: 'VendorError',
            kind,
            adapter: store.id,
          });
          await failNext(kind);
          expect(await rejection(store.head(key))).toEqual({ name: 'VendorError', kind, adapter: store.id });
        },
        'failures',
      );
    }

    test(
      'answers again after a failed call: it keeps no failure (7.3)',
      async (create) => {
        const { subject: store, driver } = await create();
        const failNext = driverMethod(driver, 'failNext');
        const key = `${fresh()}orgs/org_a/files/upl_1/original`;
        await failNext('unavailable');
        expect(await rejection(store.put(key, streamOf(PDF), { contentType: 'application/pdf' }))).not.toBeNull();
        await store.put(key, streamOf(PDF), { contentType: 'application/pdf' });
        expect(await read(store, key)).toEqual({ bytes: PDF, error: null });
      },
      'failures',
    );

    test('check resolves while the vendor answers (13.4; Q13)', async (create) => {
      const { subject: store } = await create();
      expect(await store.check()).toBeUndefined();
    });

    for (const kind of VENDOR_FAILURES) {
      test(
        `check reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (13.4; Q13)`,
        async (create) => {
          const { subject: store, driver } = await create();
          const failNext = driverMethod(driver, 'failNext');
          await failNext(kind);
          expect(await rejection(store.check())).toEqual({ name: 'VendorError', kind, adapter: store.id });
        },
        'failures',
      );
    }

    test(
      'check resolves again once the vendor recovers: it keeps no failure (7.3, "one probe is allowed through")',
      async (create) => {
        const { subject: store, driver } = await create();
        const failNext = driverMethod(driver, 'failNext');
        await failNext('unavailable');
        expect(await rejection(store.check())).not.toBeNull();
        expect(await store.check()).toBeUndefined();
      },
      'failures',
    );
  });
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice());
      controller.close();
    },
  });
}

async function putText(store: BlobStore, key: string): Promise<void> {
  await store.put(key, streamOf(utf8.encode(key)), { contentType: 'text/plain' });
}

/** Reads a stream to its end: the bytes delivered, and the error it ended with, or null. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<{ bytes: Uint8Array; error: unknown }> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let error: unknown = null;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch (caught) {
    error = caught ?? new Error('the stream ended with no error value');
  }
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return { bytes, error };
}

async function read(
  store: BlobStore,
  key: string,
  maxBytes?: number,
): Promise<{ bytes: Uint8Array; error: unknown } | null> {
  const stream = maxBytes === undefined ? await store.get(key) : await store.get(key, maxBytes);
  return stream === null ? null : drain(stream);
}

/** A stream's error as plain values both runtimes compare alike: its name, its cap, and whether it is the contracts' own class. */
function described(error: unknown): Record<string, unknown> | null {
  if (typeof error !== 'object' || error === null) return error === null ? null : { thrown: error };
  const { name, maxBytes } = error as { name?: unknown; maxBytes?: unknown };
  return { name, maxBytes, shared: error instanceof BlobTooLargeError };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}
