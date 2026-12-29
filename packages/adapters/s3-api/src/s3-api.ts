// A BlobStore over the S3 API (10.6; object storage, 7.1), on plain `fetch` with AWS Signature V4
// from aws4fetch. Cloudflare R2 and Amazon S3 both speak it, so `storage-r2` and `storage-s3` build
// their stores from this one class and differ only in their settings (design 20.2, 20.5 W1-SUPB). The
// QUESTIONS.md references below are the stores' (storage-r2 and storage-s3 share their numbers).
//
// What each method sends (10.9, 7.7):
// - `put`: PutObject, the body read whole first, so a body that fails stores nothing.
// - `get`: GetObject, streamed; with `maxBytes`, the stream stops after that many bytes and ends with
//   the contracts' BlobTooLargeError (Q14, Q87).
// - `head`: HeadObject. Its error answers carry no body, so an ambiguous one (400, 403, 404, 503) is
//   read again as a one-byte GetObject to learn the error code (Q194; QUESTIONS.md Q10).
// - `copy`: CopyObject with `x-amz-metadata-directive: REPLACE`, the checked type and
//   `Content-Disposition: attachment` (Q88). S3 can answer 200 with an error inside: it is read.
// - `delete`: DeleteObject; a missing key is not an error.
// - `deletePrefix`: ListObjectsV2 page by page, each page deleted with DeleteObjects, whose per-key
//   errors inside a 200 answer become `failedKeys` (7.7 deletion step 4; Q14).
// - `list`: ListObjectsV2, following continuation tokens.
// - `signPut`: a presigned PutObject that signs the content type, so another type is refused (10.9).
// - `signGet`: a presigned GetObject that asks for `Content-Disposition: attachment`, with the file's name
//   when one is given (10.9, downloads; contracts Q279).
// - `check`: a ListObjectsV2 of at most one key: read-only (13.4; Q13).

import { createHash } from 'node:crypto';
import type { Secret, VendorFailureKind } from '@devresponse/voice-contracts';
import {
  attachmentDisposition,
  type BlobStore,
  BlobTooLargeError,
  failureKindForStatus,
  VendorError,
} from '@devresponse/voice-contracts';
import { AwsV4Signer } from 'aws4fetch';

/** The `fetch` the store sends its requests with; tests pass their vendor fake's. */
export type Fetch = (request: Request) => Promise<Response>;

/** Where the bucket is and the keys that open it. */
export interface S3Endpoint {
  /** The bucket's base URL, where a key is appended: it ends with `/`. */
  bucketUrl: string;
  /** The bucket's name, for CopyObject's source. */
  bucket: string;
  /** The signing region: `auto` on R2, such as `ca-central-1` on S3. */
  region: string;
  accessKeyId: string;
  secretAccessKey: Secret;
}

export interface S3ApiStoreOptions {
  id: BlobStore['id'];
  /**
   * The bucket, or the names of the settings that are missing. A store with missing settings still
   * builds, so a role starts without them (a fallback has no keys until it is made Ready), and every
   * call fails as `auth`, naming them (QUESTIONS.md Q2).
   */
  endpoint: S3Endpoint | { missing: readonly string[] };
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** The signing clock. Default: the system clock. */
  now?: () => Date;
  /**
   * Milliseconds to wait for a request's answer to start, and between two pieces of a streamed body.
   * Default 60,000: a 25 MB upload must fit (QUESTIONS.md Q4).
   */
  timeoutMs?: number;
  /** The most keys one ListObjectsV2 request asks for. Default 1,000, S3's and R2's maximum. */
  listPageSize?: number;
}

/** S3's and R2's limits: keys of 1 to 1,024 UTF-8 bytes; presigned URLs valid 1 second to 7 days. */
const MAX_KEY_BYTES = 1024;
const MAX_TTL_SECONDS = 604_800;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
/**
 * Error codes that mean the account can't be used: S3's for an account with a problem, a disabled
 * account, an unpaid or unsubscribed one. They are `quota`, whatever the status (Q6, Q194; QUESTIONS.md Q3).
 */
const QUOTA_CODES = new Set([
  'AccountProblem',
  'AllAccessDisabled',
  'NotSignedUp',
  'InvalidPayment',
  'PaymentRequired',
]);
/** S3's throttling answer is a 503 with this code: capacity, not an outage (7.3). */
const THROTTLE_CODES = new Set(['SlowDown', 'TooManyRequests', 'RequestLimitExceeded']);
const AUTH_CODES = new Set([
  'AccessDenied',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'ExpiredToken',
  'InvalidToken',
  'Unauthorized',
]);

const utf8 = new TextEncoder();

/** A request on its way: its answer's start, and the timer that limits the rest. */
interface Sent {
  response: Response;
  /** Stops the timer. */
  done: () => void;
  /** Starts the timer again from zero. */
  restart: () => void;
  /** Whether the timer ran out and aborted the request. */
  aborted: () => boolean;
}

/** An answer read whole. */
interface Answer {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

export class S3ApiStore implements BlobStore {
  readonly id: BlobStore['id'];
  readonly #endpoint: S3Endpoint | { missing: readonly string[] };
  readonly #fetch: Fetch;
  readonly #now: () => Date;
  readonly #timeoutMs: number;
  readonly #pageSize: number;

  constructor(options: S3ApiStoreOptions) {
    this.id = options.id;
    this.#endpoint = options.endpoint;
    this.#fetch = options.fetch ?? ((request) => fetch(request));
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#pageSize = options.listPageSize ?? 1000;
  }

  async put(key: string, body: ReadableStream<Uint8Array>, meta?: { contentType: string }): Promise<void> {
    this.#checkKey(key);
    // Read whole before anything is sent: a body that fails stores nothing (a PUT needs its length).
    const bytes = await readAll(body);
    const response = await this.#send('PUT', key, {
      headers: { 'content-type': meta?.contentType ?? DEFAULT_CONTENT_TYPE },
      body: bytes,
    });
    if (!response.ok) throw this.#failure(response, 'put');
  }

  async get(key: string, maxBytes?: number): Promise<ReadableStream<Uint8Array> | null> {
    this.#checkKey(key);
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
      throw this.#error('invalid_request', 'maxBytes is a whole number of bytes, 0 or more');
    }
    const sent = await this.#sendStreaming('GET', key);
    const { response } = sent;
    if (!response.ok) {
      const answer = await this.#answer(sent);
      // A missing key is null; a missing bucket is a failure (QUESTIONS.md Q10).
      if (answer.status === 404 && errorCode(answer.text) !== 'NoSuchBucket') return null;
      throw this.#failure(answer, 'get');
    }
    // The timer stops until the caller reads (Q4).
    sent.done();
    return this.#streamed(response, sent, key, maxBytes);
  }

  async head(key: string): Promise<{ size: number; contentType: string } | null> {
    this.#checkKey(key);
    const response = await this.#send('HEAD', key);
    if (!response.ok) {
      if (response.status === 400 || response.status === 403 || response.status === 404 || response.status === 503) {
        // HEAD answers carry no body. Read the error code the same request gets as a GET: it tells an
        // account problem from a refused key, and a missing bucket from a missing key (Q3, Q10).
        const again = await this.#send('GET', key, { headers: { range: 'bytes=0-0' } });
        const code = errorCode(again.text);
        if (response.status === 404 && code !== 'NoSuchBucket') return null;
        if (!again.ok && (again.status !== 404 || code === 'NoSuchBucket')) throw this.#failure(again, 'head');
      }
      throw this.#failure(response, 'head');
    }
    const size = Number(response.headers.get('content-length') ?? Number.NaN);
    if (!Number.isSafeInteger(size) || size < 0) throw this.#error('unavailable', 'head answered without a size');
    return { size, contentType: response.headers.get('content-type') ?? DEFAULT_CONTENT_TYPE };
  }

  async copy(from: string, to: string, meta: { contentType: string; disposition: 'attachment' }): Promise<void> {
    this.#checkKey(from);
    this.#checkKey(to);
    const endpoint = this.#configured();
    const response = await this.#send('PUT', to, {
      headers: {
        'x-amz-copy-source': `/${encodeKey(endpoint.bucket)}/${encodeKey(from)}`,
        'x-amz-metadata-directive': 'REPLACE',
        'content-type': meta.contentType,
        'content-disposition': meta.disposition,
      },
    });
    if (!response.ok) throw this.#failure(response, 'copy');
    // CopyObject can fail after answering 200: the error is then the body (S3 API reference). The
    // body is read under the timer, so a copy that stalls after its 200 ends as `timeout`.
    if (/<Error>/.test(response.text)) throw this.#failureOf(errorCode(response.text), 500, 'copy', response.headers);
  }

  async delete(key: string): Promise<void> {
    this.#checkKey(key);
    const response = await this.#send('DELETE', key);
    // A missing key is not an error; a missing bucket is (Q10).
    if (response.ok || (response.status === 404 && errorCode(response.text) !== 'NoSuchBucket')) return;
    throw this.#failure(response, 'delete');
  }

  async deletePrefix(prefix: string): Promise<{ deleted: number; failedKeys: string[] }> {
    if (prefix === '') throw this.#error('invalid_request', 'an empty prefix would name every key');
    let deleted = 0;
    const failedKeys: string[] = [];
    for await (const page of this.#pages(prefix)) {
      if (page.length === 0) continue;
      const result = await this.#deleteObjects(page.map((entry) => entry.key));
      deleted += result.deleted;
      failedKeys.push(...result.failedKeys);
    }
    return { deleted, failedKeys };
  }

  async *list(prefix: string): AsyncIterable<{ key: string; size: number; at: Date }> {
    for await (const page of this.#pages(prefix)) yield* page;
  }

  async signPut(key: string, contentType: string, ttlSeconds: number): Promise<string> {
    this.#checkKey(key);
    if (contentType.length === 0) throw this.#error('invalid_request', 'a signed upload fixes its content type');
    // `allHeaders` signs the content type too, so an upload that sends another one is refused (10.9).
    return this.#presign('PUT', key, ttlSeconds, { 'content-type': contentType }, {});
  }

  async signGet(key: string, ttlSeconds: number, fileName?: string): Promise<string> {
    this.#checkKey(key);
    return this.#presign(
      'GET',
      key,
      ttlSeconds,
      {},
      { 'response-content-disposition': attachmentDisposition(fileName) },
    );
  }

  async check(): Promise<void> {
    const response = await this.#send('GET', null, { query: { 'list-type': '2', 'max-keys': '1' } });
    if (!response.ok) throw this.#failure(response, 'check');
  }

  // Listing and deleting ---------------------------------------------------------------------------

  async *#pages(prefix: string): AsyncIterable<Array<{ key: string; size: number; at: Date }>> {
    let token: string | null = null;
    do {
      const query: Record<string, string> = {
        'list-type': '2',
        prefix,
        'max-keys': String(this.#pageSize),
        'encoding-type': 'url',
      };
      if (token !== null) query['continuation-token'] = token;
      const response = await this.#send('GET', null, { query });
      if (!response.ok) throw this.#failure(response, 'list');
      const xml = response.text;
      const entries = elements(xml, 'Contents').map((contents) => {
        const key = urlDecoded(text(contents, 'Key') ?? '');
        const size = Number(text(contents, 'Size') ?? Number.NaN);
        const at = new Date(text(contents, 'LastModified') ?? '');
        if (key === '' || !Number.isSafeInteger(size) || Number.isNaN(at.getTime())) {
          throw this.#error('unavailable', 'list answered with an entry it could not read');
        }
        return { key, size, at };
      });
      yield entries;
      token = text(xml, 'IsTruncated') === 'true' ? (text(xml, 'NextContinuationToken') ?? null) : null;
      if (text(xml, 'IsTruncated') === 'true' && token === null) {
        throw this.#error('unavailable', 'list was cut short without a continuation token');
      }
    } while (token !== null);
  }

  async #deleteObjects(keys: string[]): Promise<{ deleted: number; failedKeys: string[] }> {
    const body = utf8.encode(
      `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>false</Quiet>${keys
        .map((key) => `<Object><Key>${escapeXml(key)}</Key></Object>`)
        .join('')}</Delete>`,
    );
    const response = await this.#send('POST', null, {
      query: { delete: '' },
      headers: {
        'content-type': 'application/xml',
        // DeleteObjects needs an integrity check of its body (S3 API reference).
        'content-md5': createHash('md5').update(body).digest('base64'),
      },
      body,
    });
    if (!response.ok) throw this.#failure(response, 'deletePrefix');
    const xml = response.text;
    // R2 and S3 answer 200 even when a key failed: each failure is an <Error> inside (7.7, step 4).
    const failed = elements(xml, 'Error').map((error) => text(error, 'Key') ?? '');
    const deleted = elements(xml, 'Deleted').length;
    const asked = new Set(keys);
    const failedKeys = failed.filter((key) => asked.has(key));
    // A key the answer names neither way is not known to be gone: report it as failed.
    const named = new Set([...failed, ...elements(xml, 'Deleted').map((entry) => text(entry, 'Key') ?? '')]);
    for (const key of keys) if (!named.has(key)) failedKeys.push(key);
    return { deleted, failedKeys };
  }

  // Requests ----------------------------------------------------------------------------------------

  #configured(): S3Endpoint {
    const endpoint = this.#endpoint;
    if ('missing' in endpoint) {
      throw this.#error('auth', `the ${this.id} store is not configured: set ${endpoint.missing.join(', ')}`);
    }
    return endpoint;
  }

  #checkKey(key: string): void {
    const bytes = utf8.encode(key).length;
    if (bytes === 0 || bytes > MAX_KEY_BYTES) {
      throw this.#error('invalid_request', `a key has 1 to ${MAX_KEY_BYTES} UTF-8 bytes`);
    }
    // A URL parser resolves `.` and `..` segments, so such a key would address another key, or on a
    // path-style URL another bucket (QUESTIONS.md Q11).
    if (key.split('/').some((segment) => segment === '.' || segment === '..')) {
      throw this.#error('invalid_request', 'a key has no `.` or `..` segment');
    }
  }

  #url(key: string | null, query: Record<string, string>): URL {
    const url = new URL(this.#configured().bucketUrl + (key === null ? '' : encodeKey(key)));
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
  }

  async #presign(
    method: 'GET' | 'PUT',
    key: string,
    ttlSeconds: number,
    headers: Record<string, string>,
    query: Record<string, string>,
  ): Promise<string> {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
      throw this.#error('invalid_request', `a signed URL lives 1 to ${MAX_TTL_SECONDS} seconds`);
    }
    const endpoint = this.#configured();
    const url = this.#url(key, { ...query, 'X-Amz-Expires': String(ttlSeconds) });
    const signer = new AwsV4Signer({
      method,
      url: url.toString(),
      headers,
      accessKeyId: endpoint.accessKeyId,
      secretAccessKey: endpoint.secretAccessKey.reveal(),
      service: 's3',
      region: endpoint.region,
      datetime: amzDate(this.#now()),
      signQuery: true,
      allHeaders: true,
    });
    const signed = await signer.sign();
    return signed.url.toString();
  }

  async #signed(
    method: string,
    key: string | null,
    init: { query?: Record<string, string>; headers?: Record<string, string>; body?: Uint8Array },
    signal: AbortSignal,
  ): Promise<Request> {
    const endpoint = this.#configured();
    const url = this.#url(key, init.query ?? {});
    const body = init.body ?? new Uint8Array(0);
    const signer = new AwsV4Signer({
      method,
      url: url.toString(),
      headers: { ...init.headers, 'x-amz-content-sha256': createHash('sha256').update(body).digest('hex') },
      accessKeyId: endpoint.accessKeyId,
      secretAccessKey: endpoint.secretAccessKey.reveal(),
      service: 's3',
      region: endpoint.region,
      datetime: amzDate(this.#now()),
    });
    const signed = await signer.sign();
    return new Request(signed.url.toString(), {
      method,
      headers: signed.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      signal,
    });
  }

  /**
   * Sends a request and reads its whole answer under the timer, re-armed for each piece, so an answer
   * that stalls ends as `timeout` and one cut short as `unavailable`, both VendorErrors (QUESTIONS.md Q4).
   */
  async #send(
    method: string,
    key: string | null,
    init: { query?: Record<string, string>; headers?: Record<string, string>; body?: Uint8Array } = {},
  ): Promise<Answer> {
    return this.#answer(await this.#sendStreaming(method, key, init));
  }

  /** Reads a sent request's whole answer under its timer, then stops the timer. */
  async #answer(sent: Sent): Promise<Answer> {
    const { response } = sent;
    try {
      const body = response.body;
      const parts: Uint8Array[] = [];
      if (body !== null) {
        const reader = body.getReader();
        for (;;) {
          sent.restart();
          let piece: Awaited<ReturnType<typeof reader.read>>;
          try {
            piece = await reader.read();
          } catch (cause) {
            throw this.#error(sent.aborted() ? 'timeout' : 'unavailable', 'the answer stopped arriving', cause);
          }
          if (piece.done) break;
          parts.push(piece.value);
        }
      }
      return {
        status: response.status,
        ok: response.ok,
        headers: response.headers,
        text: new TextDecoder().decode(concat(parts)),
      };
    } finally {
      sent.done();
    }
  }

  /**
   * Sends a request; the caller reads the body and calls `done` when it no longer needs the timer.
   * `restart` re-arms the timer, so a streamed body that stalls ends as `timeout`.
   */
  async #sendStreaming(
    method: string,
    key: string | null,
    init: { query?: Record<string, string>; headers?: Record<string, string>; body?: Uint8Array } = {},
  ): Promise<Sent> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.#timeoutMs);
    };
    const request = await this.#signed(method, key, init, controller.signal);
    arm();
    try {
      const response = await this.#fetch(request);
      return { response, done: () => clearTimeout(timer), restart: arm, aborted: () => timedOut };
    } catch (cause) {
      clearTimeout(timer);
      if (timedOut) throw this.#error('timeout', `${method} got no answer within ${this.#timeoutMs} ms`, cause);
      throw this.#error('unavailable', `${method} failed before an answer`, cause);
    }
  }

  #streamed(response: Response, sent: Sent, key: string, maxBytes: number | undefined): ReadableStream<Uint8Array> {
    const body = response.body;
    if (body === null) {
      sent.done();
      return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    }
    const reader = body.getReader();
    let seen = 0;
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        // The timer runs only while a read waits for the store, never while a chunk waits for the
        // caller, so a slow reader is never reported as the store's timeout.
        sent.restart();
        let piece: Awaited<ReturnType<typeof reader.read>>;
        try {
          piece = await reader.read();
          sent.done();
        } catch (cause) {
          sent.done();
          const kind = sent.aborted() ? 'timeout' : 'unavailable';
          controller.error(this.#error(kind, 'the object stopped arriving', cause));
          return;
        }
        if (piece.done) {
          sent.done();
          controller.close();
          return;
        }
        const chunk = piece.value;
        if (maxBytes !== undefined && seen + chunk.byteLength > maxBytes) {
          const room = maxBytes - seen;
          if (room > 0) controller.enqueue(chunk.slice(0, room));
          seen = maxBytes;
          sent.done();
          await reader.cancel().catch(() => {});
          controller.error(new BlobTooLargeError(key, maxBytes));
          return;
        }
        seen += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel: async (reason) => {
        sent.done();
        await reader.cancel(reason).catch(() => {});
      },
    });
  }

  // Failures ----------------------------------------------------------------------------------------

  /** The VendorError for a failed answer, from its error code when it has one (Q6, Q194). */
  #failure(answer: Answer, method: string): VendorError {
    return this.#failureOf(errorCode(answer.text), answer.status, method, answer.headers);
  }

  #failureOf(code: string | null, status: number, method: string, headers: Headers): VendorError {
    const kind = failureKind(code, status);
    const retryAfter = Number(headers.get('retry-after') ?? Number.NaN);
    return new VendorError({
      kind,
      adapter: this.id,
      status,
      message: `${this.id} ${method} failed: ${status}${code === null ? '' : ` ${code}`}${
        code === 'NoSuchBucket' ? ': the bucket does not exist; check the bucket setting (QUESTIONS.md Q10)' : ''
      }`,
      ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
    });
  }

  #error(kind: VendorFailureKind, message: string, cause?: unknown): VendorError {
    return new VendorError({ kind, adapter: this.id, message: `${this.id}: ${message}`, cause });
  }
}

/** A failure's kind: the error code decides where it is known, else the status (Q194). */
export function failureKind(code: string | null, status: number): VendorFailureKind {
  if (status === 402 || (code !== null && QUOTA_CODES.has(code))) return 'quota';
  if (status === 429 || (code !== null && THROTTLE_CODES.has(code))) return 'rate_limited';
  // A missing bucket is a configuration failure, like missing settings (Q2): never `not_found`, which
  // would let a mistyped bucket pass as missing keys (QUESTIONS.md Q10).
  if (code === 'NoSuchBucket') return 'auth';
  if (code === 'NoSuchKey') return 'not_found';
  if (code !== null && AUTH_CODES.has(code)) return 'auth';
  if (code === 'RequestTimeout') return 'timeout';
  return failureKindForStatus(status);
}

function errorCode(xml: string): string | null {
  const error = elements(xml, 'Error')[0];
  return error === undefined ? null : (text(error, 'Code') ?? null);
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return concat(parts);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

/** A key in a URL path: each segment percent-encoded as RFC 3986 asks, the slashes kept. */
export function encodeKey(key: string): string {
  return key
    .split('/')
    .map((segment) =>
      encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/');
}

/** `20260101T000000Z`, SigV4's time format. */
export function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/** ListObjectsV2 with `encoding-type=url` encodes keys as form values: `+` for a space. */
function urlDecoded(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, ' '));
}

/** The inner XML of every `<name>` element; S3's answers have no attributes on these. */
function elements(xml: string, name: string): string[] {
  const found: string[] = [];
  const open = `<${name}>`;
  const close = `</${name}>`;
  let at = xml.indexOf(open);
  while (at !== -1) {
    const end = xml.indexOf(close, at + open.length);
    if (end === -1) break;
    found.push(xml.slice(at + open.length, end));
    at = xml.indexOf(open, end + close.length);
  }
  return found;
}

/** The text of the first `<name>` element, entities decoded. */
function text(xml: string, name: string): string | undefined {
  const inner = elements(xml, name)[0];
  return inner === undefined ? undefined : unescapeXml(inner);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const code = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
    return String.fromCodePoint(code);
  });
}
