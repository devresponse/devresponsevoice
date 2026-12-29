// Object storage (7.1): Cloudflare R2 live, Amazon S3 the fallback. New writes go to the active
// store; reads try both. Adapters: W1-SUPB. Keys follow 10.9: `staging/{org}/{upload}` and
// `orgs/{org}/files/{upload}/original`, built by `uploadStagingKey` and `uploadFinalKey`
// (domains/uploads.ts).

import type { AdapterLevel, AdapterLookup } from './dependency.ts';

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

/** The longest file name `attachmentDisposition` writes, in characters. */
const FILE_NAME_MAX_CHARS = 150;

/**
 * The Content-Disposition of a download (10.9): always `attachment`, with the name to save the file as
 * when there is one (QUESTIONS.md Q279). The name may come from a stranger, such as an email's
 * attachment, so it is only ever a name: folders before it, control characters and the invisible
 * characters that can make `exe.pdf` read as `pdf.exe` are left out. It holds no space, which a signed
 * URL's query could carry in two ways.
 */
export function attachmentDisposition(fileName?: string): string {
  const base = (fileName ?? '').split(/[\\/]/).at(-1) ?? '';
  const clean = Array.from(
    base
      .toWellFormed()
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
      .trim(),
  );
  if (clean.length === 0) return 'attachment';
  const dot = clean.lastIndexOf('.');
  const ending = dot > 0 && clean.length - dot <= 20 ? clean.slice(dot) : [];
  const name =
    clean.length <= FILE_NAME_MAX_CHARS
      ? clean.join('')
      : [...clean.slice(0, FILE_NAME_MAX_CHARS - ending.length), ...ending].join('');
  const plain = name.replace(/[^A-Za-z0-9._-]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (one) => `%${one.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment;filename="${plain}";filename*=UTF-8''${encoded}`;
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
  /**
   * A signed GET URL, served as an attachment (10.9, downloads), under `fileName` when given
   * (`attachmentDisposition`), else under the key's last part.
   */
  signGet(key: string, ttlSeconds: number, fileName?: string): Promise<string>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}

/**
 * The stores that may hold an object Voice wrote, in the binding's order: every storage adapter but a
 * Coded one (QUESTIONS.md Q268). A store takes writes only while it is the live one, an adapter becomes
 * live only from Ready, and no level goes back to Coded (7.4), so a Coded store has never held an
 * object, and it has no settings to be reached with. Reads that try both stores (7.1), deletions "in R2
 * and S3" (7.7 step 4, the organization purge) and the storage reconciler (7.7 "Orphans") go through
 * these, never through every adapter `adapters('storage')` lists.
 */
export function storesThatMayHold(
  lookup: Pick<AdapterLookup, 'adapters'>,
): Array<{ id: string; level: AdapterLevel; adapter: BlobStore }> {
  return lookup.adapters('storage').filter((store) => store.level !== 'coded');
}
