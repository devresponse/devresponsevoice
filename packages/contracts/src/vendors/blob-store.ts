// Object storage (7.1): Cloudflare R2 live, Amazon S3 the fallback. New writes go to the active
// store; reads try both. Adapters: W1-SUPB. Keys follow 10.9: `staging/{org}/{upload}` and
// `orgs/{org}/files/{upload}/original`, built by `uploadStagingKey` and `uploadFinalKey`
// (domains/uploads.ts).

/**
 * The error a capped `get` stream ends with when the object is larger than `maxBytes`, after delivering
 * at most that many bytes, so a reader can tell a file over the cap from a network failure (7.7).
 */
export class BlobTooLargeError extends Error {
  override readonly name = 'BlobTooLargeError';
  readonly maxBytes: number;

  constructor(key: string, maxBytes: number) {
    super(`${key} is larger than ${maxBytes} bytes`);
    this.maxBytes = maxBytes;
  }
}

export interface BlobStore {
  readonly id: 'r2' | 's3';
  put(key: string, body: ReadableStream<Uint8Array>, meta?: { contentType: string }): Promise<void>;
  /**
   * Null when the key doesn't exist. With `maxBytes`, the stream errors with a BlobTooLargeError
   * once the object turns out to be larger; an object of exactly `maxBytes` reads whole.
   */
  get(key: string, maxBytes?: number): Promise<ReadableStream<Uint8Array> | null>;
  head(key: string): Promise<{ size: number; contentType: string } | null>;
  /** Copies to a key no signed URL can write, as an attachment with the checked type (10.9, step 4). */
  copy(from: string, to: string, meta: { contentType: string; disposition: 'attachment' }): Promise<void>;
  /**
   * Deletes every key under the prefix. Reads the per-key errors of each batch, because R2 answers
   * 200 even when a key failed (7.7, deletion step 4).
   */
  deletePrefix(prefix: string): Promise<{ deleted: number; failedKeys: string[] }>;
  /** Deletes one object, such as the staging copy after `/complete` (10.9, step 4). A missing key is not an error. */
  delete(key: string): Promise<void>;
  /** Every key under the prefix, for the storage reconciler (7.7, "Orphans"). */
  list(prefix: string): AsyncIterable<{ key: string; size: number; at: Date }>;
  /** A signed PUT URL that fixes the content type (10.9, step 2). */
  signPut(key: string, contentType: string, ttlSeconds: number): Promise<string>;
  /** A signed GET URL, served as an attachment (10.9, downloads). */
  signGet(key: string, ttlSeconds: number): Promise<string>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
