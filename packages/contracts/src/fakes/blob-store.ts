// An in-memory BlobStore (10.6; object storage, 7.1) that behaves as R2 and S3 do for Voice's uses:
// signed uploads (10.9), capped reads for the parser (7.7) and verified deletion (7.7). Like every
// vendor fake it is provisional until phase 0's recorded traffic replaces it (20.1 row 1).

import { attachmentDisposition, type BlobStore, BlobTooLargeError } from '../vendors/blob-store.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

type BlobMethod = Exclude<keyof BlobStore, 'id'>;

export interface FakeBlobStoreOptions {
  /** Default `r2`. */
  id?: BlobStore['id'];
  /**
   * The store's clock, for object times and signed-URL expiry. Default: stopped at 2026-01-01T00:00:00Z,
   * so that runs are deterministic; a test that lets signed URLs expire gives a clock it can move.
   */
  now?: () => Date;
}

/** What a browser gets from a PUT through a signed URL (10.9, step 3). */
export type FakeSignedUploadResult =
  | { status: 200 }
  | { status: 403; reason: 'bad_signature' | 'expired' | 'content_type_mismatch' };

/** What a browser gets from a GET through a signed URL (10.9, downloads). */
export type FakeSignedDownloadResult =
  | { status: 200; body: Uint8Array; contentType: string; disposition: string }
  | { status: 403; reason: 'bad_signature' | 'expired' }
  | { status: 404; reason: 'not_found' };

type StoredObject = { bytes: Uint8Array; contentType: string; disposition: 'attachment' | null; at: Date };

/** The default clock's time: it never moves. */
const FAKE_STORAGE_EPOCH_MS = Date.UTC(2026, 0, 1);
/** S3's and R2's limits: keys of 1 to 1,024 UTF-8 bytes, signed URLs valid for at most 7 days. */
const MAX_KEY_BYTES = 1024;
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
const FIXED_PARAMETER = { put: 'content-type', get: 'response-content-disposition' } as const;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
/** `get` streams in pieces of this size, so readers see more than one chunk. */
const CHUNK_BYTES = 64 * 1024;

const utf8 = new TextEncoder();

/**
 * Objects live in memory with their content type, size, time and, after `copy`, their
 * `attachment` disposition. Keys match prefixes as plain strings and list in UTF-8 byte order, as on
 * S3 and R2. `get` with `maxBytes` reads an object of at most that size whole; a larger one delivers
 * exactly `maxBytes` bytes, then ends the stream with a BlobTooLargeError (7.7; Q14). `delete` of a
 * missing key resolves, as S3's DeleteObject answers 204 (Q14). `deletePrefix` refuses an empty prefix
 * (`invalid_request`), which would name every key. `check` reads nothing and changes nothing (13.4);
 * it fails only as planned.
 *
 * Signed URLs are fake (`https://{id}.fake-storage.invalid/object?...`) but checked like real ones:
 * the signature covers the operation, key, content type and expiry, and expiry follows the clock.
 * TTLs run from 1 second to 7 days; a key has 1 to 1,024 UTF-8 bytes (`invalid_request` otherwise).
 *
 * Test controls: `uploadThroughSignedUrl`, `downloadThroughSignedUrl`, `failNextDeleteOf`,
 * `dispositionOf`, `seed`, `bytesOf`, `keys`, `checkCount`, `failNext`, `failAlways`, `recover`.
 */
export class FakeBlobStore implements BlobStore {
  readonly id: BlobStore['id'];
  readonly #now: () => Date;
  readonly #objects = new Map<string, StoredObject>();
  readonly #failingDeletes = new Map<string, number>();
  readonly #failures = new FailurePlan<BlobMethod>();
  #checks = 0;

  constructor(options: FakeBlobStoreOptions = {}) {
    this.id = options.id ?? 'r2';
    this.#now = options.now ?? (() => new Date(FAKE_STORAGE_EPOCH_MS));
  }

  async put(key: string, body: ReadableStream<Uint8Array>, meta?: { contentType: string }): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'put');
    this.#checkKey(key);
    // Read the whole body first: a body that fails stores nothing, as with a real PUT.
    const bytes = await readAll(body);
    this.#store(key, bytes, meta?.contentType ?? DEFAULT_CONTENT_TYPE, null);
  }

  async get(key: string, maxBytes?: number): Promise<ReadableStream<Uint8Array> | null> {
    this.#failures.throwIfPlanned(this.id, 'get');
    this.#checkKey(key);
    if (maxBytes !== undefined && !(Number.isInteger(maxBytes) && maxBytes >= 0)) {
      throw this.#invalid('maxBytes must be a whole number of bytes');
    }
    const object = this.#objects.get(key);
    return object === undefined ? null : streamOf(key, object.bytes, maxBytes);
  }

  async head(key: string): Promise<{ size: number; contentType: string } | null> {
    this.#failures.throwIfPlanned(this.id, 'head');
    this.#checkKey(key);
    const object = this.#objects.get(key);
    return object === undefined ? null : { size: object.bytes.length, contentType: object.contentType };
  }

  async copy(from: string, to: string, meta: { contentType: string; disposition: 'attachment' }): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'copy');
    this.#checkKey(from);
    this.#checkKey(to);
    const source = this.#objects.get(from);
    if (source === undefined) {
      throw new VendorError({ kind: 'not_found', adapter: this.id, status: 404, message: `no object at ${from}` });
    }
    this.#store(to, source.bytes.slice(), meta.contentType, meta.disposition);
  }

  async deletePrefix(prefix: string): Promise<{ deleted: number; failedKeys: string[] }> {
    this.#failures.throwIfPlanned(this.id, 'deletePrefix');
    if (prefix.length === 0) throw this.#invalid('an empty prefix would delete every key');
    let deleted = 0;
    const failedKeys: string[] = [];
    for (const key of this.#keysUnder(prefix)) {
      const failing = this.#failingDeletes.get(key) ?? 0;
      if (failing > 0) {
        if (failing === 1) this.#failingDeletes.delete(key);
        else this.#failingDeletes.set(key, failing - 1);
        failedKeys.push(key);
        continue;
      }
      this.#objects.delete(key);
      deleted += 1;
    }
    return { deleted, failedKeys };
  }

  async delete(key: string): Promise<void> {
    this.#failures.throwIfPlanned(this.id, 'delete');
    this.#checkKey(key);
    this.#objects.delete(key);
  }

  async *list(prefix: string): AsyncGenerator<{ key: string; size: number; at: Date }> {
    this.#failures.throwIfPlanned(this.id, 'list');
    for (const key of this.#keysUnder(prefix)) {
      const object = this.#objects.get(key);
      if (object !== undefined) yield { key, size: object.bytes.length, at: new Date(object.at) };
    }
  }

  async signPut(key: string, contentType: string, ttlSeconds: number): Promise<string> {
    this.#failures.throwIfPlanned(this.id, 'signPut');
    this.#checkKey(key);
    this.#checkTtl(ttlSeconds);
    if (contentType.length === 0) throw this.#invalid('a signed upload needs a content type');
    return this.#signedUrl('put', key, contentType, ttlSeconds);
  }

  async signGet(key: string, ttlSeconds: number, fileName?: string): Promise<string> {
    this.#failures.throwIfPlanned(this.id, 'signGet');
    this.#checkKey(key);
    this.#checkTtl(ttlSeconds);
    return this.#signedUrl('get', key, attachmentDisposition(fileName), ttlSeconds);
  }

  async check(): Promise<void> {
    this.#checks += 1;
    this.#failures.throwIfPlanned(this.id, 'check');
  }

  /**
   * Test control: a browser's PUT through a URL from `signPut` (10.9, step 3). It is refused when
   * the URL was altered or has expired by the clock, or when `contentType` isn't the signed type;
   * otherwise the body is stored under the signed key with that type.
   */
  async uploadThroughSignedUrl(url: string, body: Uint8Array, contentType: string): Promise<FakeSignedUploadResult> {
    const signed = this.#verify(url, 'put');
    if ('reason' in signed) return { status: 403, reason: signed.reason };
    if (contentType !== signed.fixed) return { status: 403, reason: 'content_type_mismatch' };
    this.#store(signed.key, body.slice(), contentType, null);
    return { status: 200 };
  }

  /** Test control: a browser's GET through a URL from `signGet`, always served as an attachment (10.9, downloads). */
  async downloadThroughSignedUrl(url: string): Promise<FakeSignedDownloadResult> {
    const signed = this.#verify(url, 'get');
    if ('reason' in signed) return { status: 403, reason: signed.reason };
    const object = this.#objects.get(signed.key);
    if (object === undefined) return { status: 404, reason: 'not_found' };
    return { status: 200, body: object.bytes.slice(), contentType: object.contentType, disposition: signed.fixed };
  }

  /**
   * Test control: the next `times` deletes of `key` by `deletePrefix` (default 1) fail: it reports the
   * key in `failedKeys` and leaves it in place, the way R2 reports per-key errors in a 200 (7.7,
   * deletion step 4). A single `delete` fails as a whole instead: plan it with `failNext(kind, { method: 'delete' })`.
   */
  failNextDeleteOf(key: string, times = 1): void {
    this.#failingDeletes.set(key, (this.#failingDeletes.get(key) ?? 0) + times);
  }

  /** Test control: the Content-Disposition stored with a key: `attachment` after `copy`; null after a put or when missing. */
  dispositionOf(key: string): 'attachment' | null {
    return this.#objects.get(key)?.disposition ?? null;
  }

  /** Test control: stores an object directly, as a put would. */
  seed(key: string, body: Uint8Array | string, contentType = DEFAULT_CONTENT_TYPE): void {
    this.#checkKey(key);
    this.#store(key, typeof body === 'string' ? utf8.encode(body) : body.slice(), contentType, null);
  }

  /** Test control: an object's bytes, or null when the key doesn't exist. */
  bytesOf(key: string): Uint8Array | null {
    return this.#objects.get(key)?.bytes.slice() ?? null;
  }

  /** Test control: every key in the store, in key order. */
  keys(): string[] {
    return this.#keysUnder('');
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#checks;
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) throw `failure`:
   * a VendorError of that kind naming this adapter, or the given error itself.
   */
  failNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: BlobMethod } = {},
  ): void {
    this.#failures.add(failure, options.method, options.times ?? 1);
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  failAlways(failure: VendorFailureKind | VendorError = 'unavailable', options: { method?: BlobMethod } = {}): void {
    this.#failures.add(failure, options.method, Number.POSITIVE_INFINITY);
  }

  /** Test control: cancels every planned failure, but not `failNextDeleteOf`. */
  recover(): void {
    this.#failures.clear();
  }

  #store(key: string, bytes: Uint8Array, contentType: string, disposition: 'attachment' | null): void {
    this.#objects.set(key, { bytes, contentType, disposition, at: this.#now() });
  }

  #keysUnder(prefix: string): string[] {
    return [...this.#objects.keys()].filter((key) => key.startsWith(prefix)).sort(byUtf8);
  }

  /** `fixed` is what the signature fixes besides the key: a PUT's content type, a GET's disposition. */
  #signedUrl(op: 'put' | 'get', key: string, fixed: string, ttlSeconds: number): string {
    const expires = Math.floor(this.#now().getTime() / 1000) + ttlSeconds;
    const url = new URL(`https://${this.id}.fake-storage.invalid/object`);
    url.searchParams.set('op', op);
    url.searchParams.set('key', key);
    url.searchParams.set(FIXED_PARAMETER[op], fixed);
    url.searchParams.set('expires', String(expires));
    url.searchParams.set('signature', this.#signature(op, key, fixed, expires));
    return url.toString();
  }

  #verify(url: string, op: 'put' | 'get'): { key: string; fixed: string } | { reason: 'bad_signature' | 'expired' } {
    const parsed = new URL(url);
    const params = parsed.searchParams;
    const key = params.get('key');
    const signature = params.get('signature');
    const expires = Number(params.get('expires'));
    const fixed = params.get(FIXED_PARAMETER[op]) ?? '';
    if (
      parsed.host !== `${this.id}.fake-storage.invalid` ||
      params.get('op') !== op ||
      key === null ||
      !Number.isInteger(expires) ||
      signature !== this.#signature(op, key, fixed, expires)
    ) {
      return { reason: 'bad_signature' };
    }
    if (this.#now().getTime() >= expires * 1000) return { reason: 'expired' };
    return { key, fixed };
  }

  #signature(op: string, key: string, fixed: string, expires: number): string {
    return hash32(['fake-storage', this.id, op, key, fixed, String(expires)].join('\n'))
      .toString(16)
      .padStart(8, '0');
  }

  #checkKey(key: string): void {
    const bytes = utf8.encode(key).length;
    if (bytes === 0 || bytes > MAX_KEY_BYTES) throw this.#invalid(`a key has 1 to ${MAX_KEY_BYTES} UTF-8 bytes`);
  }

  #checkTtl(ttlSeconds: number): void {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
      throw this.#invalid(`a signed URL lasts 1 to ${MAX_TTL_SECONDS} seconds`);
    }
  }

  #invalid(message: string): VendorError {
    return new VendorError({ kind: 'invalid_request', adapter: this.id, status: 400, message });
  }
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function streamOf(key: string, bytes: Uint8Array, maxBytes: number | undefined): ReadableStream<Uint8Array> {
  const tooLarge = maxBytes !== undefined && bytes.length > maxBytes;
  const end = tooLarge ? maxBytes : bytes.length;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset < end) {
        const next = Math.min(offset + CHUNK_BYTES, end);
        controller.enqueue(bytes.slice(offset, next));
        offset = next;
      } else if (tooLarge) {
        controller.error(new BlobTooLargeError(key, end));
      } else {
        controller.close();
      }
    },
  });
}

/** S3 and R2 list keys in UTF-8 byte order, which differs from JavaScript's UTF-16 order. */
function byUtf8(a: string, b: string): number {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const length = Math.min(x.length, y.length);
  for (let i = 0; i < length; i += 1) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return x.length - y.length;
}

/** FNV-1a, finished with murmur3's mixer. A fake signature: it detects edits, it doesn't secure anything. */
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** Planned failures (a test control): the first rule that matches a call throws, until it runs out. */
class FailurePlan<M extends string> {
  #rules: Array<{ failure: VendorFailureKind | VendorError; method: M | undefined; left: number }> = [];

  add(failure: VendorFailureKind | VendorError, method: M | undefined, times: number): void {
    this.#rules.push({ failure, method, left: times });
  }

  clear(): void {
    this.#rules = [];
  }

  throwIfPlanned(adapter: string, method: M): void {
    const rule = this.#rules.find((r) => r.left > 0 && (r.method === undefined || r.method === method));
    if (rule === undefined) return;
    rule.left -= 1;
    if (typeof rule.failure !== 'string') throw rule.failure;
    throw new VendorError({ kind: rule.failure, adapter, message: `injected ${rule.failure} failure in ${method}` });
  }
}
