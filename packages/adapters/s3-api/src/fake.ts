// An HTTP-level fake of the S3 API, as R2 and S3 answer it, for the stores' tests only (exported as
// `@devresponse/voice-adapter-s3-api/fake`, like the contracts' `/fakes`): the store's
// requests reach it through the `fetch` option, and the suite's browser transfers through signed URLs
// reach it the same way. It checks AWS Signature V4 on every request with its own implementation
// (node:crypto), independent of the signer the adapter uses, and expiry against its own clock.
// Built from the S3 API reference: PutObject, GetObject (with `response-content-disposition`),
// HeadObject, CopyObject (`x-amz-metadata-directive`), DeleteObject, DeleteObjects (per-key errors
// inside a 200) and ListObjectsV2 (`continuation-token`, `encoding-type=url`).

import { createHash, createHmac } from 'node:crypto';
import type { VendorFailureKind } from '@devresponse/voice-contracts';

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  disposition: string | null;
  at: Date;
}

export interface FakeS3Options {
  /** The bucket's base URL, as the store is given it, ending with `/`. */
  bucketUrl: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: () => Date;
  /** ListObjectsV2's page size limit. Default 1,000. */
  maxKeys?: number;
}

/** SigV4 allows a request's time to differ from the server's by 15 minutes. */
const MAX_SKEW_MS = 15 * 60 * 1000;
const MAX_TTL_SECONDS = 604_800;

export class FakeS3 {
  readonly #options: FakeS3Options;
  readonly #objects = new Map<string, StoredObject>();
  readonly #failures: VendorFailureKind[] = [];
  readonly #deleteFailures = new Set<string>();
  /** A HEAD that failed: the GET of the same key that follows fails the same way, as an account problem persists. */
  #headFailure: { key: string; kind: VendorFailureKind } | null = null;
  /** Every request received, oldest first: method, key and query names (a test control). */
  readonly requests: Array<{ method: string; key: string; query: string[] }> = [];

  constructor(options: FakeS3Options) {
    this.#options = options;
  }

  /** Test control: the next request fails in the way `kind` names, as S3 or R2 sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** Test control: the next DeleteObjects of `key` reports it as failed inside a 200 answer. */
  failNextDeleteOf(key: string): void {
    this.#deleteFailures.add(key);
  }

  /** Test control: the Content-Disposition stored with a key, or null. */
  dispositionOf(key: string): string | null {
    return this.#objects.get(key)?.disposition ?? null;
  }

  /** Test control: the keys stored, sorted. */
  keys(): string[] {
    return [...this.#objects.keys()].sort(byUtf8);
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const base = new URL(this.#options.bucketUrl);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
      return xmlError(404, 'NoSuchBucket', request.method);
    }
    const key = decodeURIComponent(url.pathname.slice(base.pathname.length));
    this.requests.push({ method: request.method, key, query: [...url.searchParams.keys()] });

    const planned = this.#failures.shift();
    if (planned !== undefined) {
      if (request.method === 'HEAD') this.#headFailure = { key, kind: planned };
      return this.#fail(planned, request);
    }
    const followUp = this.#headFailure;
    this.#headFailure = null;
    if (followUp !== null && request.method === 'GET' && followUp.key === key)
      return this.#fail(followUp.kind, request);

    const body = new Uint8Array(await request.arrayBuffer());
    const refused = this.#verify(request, url, body);
    if (refused !== null) return refused;

    switch (request.method) {
      case 'PUT':
        return request.headers.has('x-amz-copy-source') ? this.#copy(request, key) : this.#put(request, key, body);
      case 'GET':
        return key === '' ? this.#list(url) : this.#get(key, url, request.method);
      case 'HEAD':
        return this.#get(key, url, request.method);
      case 'DELETE':
        this.#objects.delete(key);
        return new Response(null, { status: 204 });
      case 'POST':
        if (key === '' && url.searchParams.has('delete')) return this.#deleteObjects(request, body);
        return xmlError(400, 'InvalidRequest', request.method);
      default:
        return xmlError(405, 'MethodNotAllowed', request.method);
    }
  };

  async #fail(kind: VendorFailureKind, request: Request): Promise<Response> {
    switch (kind) {
      case 'unavailable':
        return xmlError(503, 'ServiceUnavailable', request.method);
      case 'timeout':
        return hangUntilAborted(request);
      case 'quota':
        // An account that can't be used: S3's 403 AccountProblem (storage QUESTIONS.md Q3).
        return xmlError(403, 'AccountProblem', request.method);
      case 'rate_limited':
        return xmlError(429, 'TooManyRequests', request.method);
      case 'auth':
        return xmlError(403, 'AccessDenied', request.method);
      case 'not_found':
        return xmlError(404, 'NoSuchKey', request.method);
      case 'invalid_request':
        return xmlError(400, 'InvalidRequest', request.method);
    }
  }

  #put(request: Request, key: string, body: Uint8Array): Response {
    this.#objects.set(key, {
      bytes: body,
      contentType: request.headers.get('content-type') ?? 'application/octet-stream',
      disposition: request.headers.get('content-disposition'),
      at: this.#options.now(),
    });
    return new Response(null, { status: 200, headers: { etag: `"${md5Hex(body)}"` } });
  }

  #copy(request: Request, key: string): Response {
    const source = decodeURIComponent(request.headers.get('x-amz-copy-source') ?? '').replace(/^\//, '');
    const prefix = `${this.#options.bucket}/`;
    if (!source.startsWith(prefix)) return xmlError(400, 'InvalidArgument', request.method);
    const from = this.#objects.get(source.slice(prefix.length));
    if (from === undefined) return xmlError(404, 'NoSuchKey', request.method);
    const replace = request.headers.get('x-amz-metadata-directive') === 'REPLACE';
    this.#objects.set(key, {
      bytes: from.bytes.slice(),
      contentType: replace ? (request.headers.get('content-type') ?? 'application/octet-stream') : from.contentType,
      disposition: replace ? request.headers.get('content-disposition') : from.disposition,
      at: this.#options.now(),
    });
    return xml(
      200,
      `<CopyObjectResult><LastModified>${this.#options.now().toISOString()}</LastModified><ETag>"${md5Hex(from.bytes)}"</ETag></CopyObjectResult>`,
    );
  }

  #get(key: string, url: URL, method: string): Response {
    const object = this.#objects.get(key);
    if (object === undefined)
      return method === 'HEAD' ? new Response(null, { status: 404 }) : xmlError(404, 'NoSuchKey', method);
    const headers = new Headers({
      'content-type': url.searchParams.get('response-content-type') ?? object.contentType,
      'content-length': String(object.bytes.length),
      'last-modified': object.at.toUTCString(),
    });
    const disposition = url.searchParams.get('response-content-disposition') ?? object.disposition;
    if (disposition !== null) headers.set('content-disposition', disposition);
    if (method === 'HEAD') return new Response(null, { status: 200, headers });
    // Served in pieces, so readers see more than one chunk.
    const bytes = object.bytes;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 16 * 1024) controller.enqueue(bytes.slice(at, at + 16 * 1024));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers });
  }

  #list(url: URL): Response {
    if (url.searchParams.get('list-type') !== '2') return xmlError(400, 'InvalidArgument', 'GET');
    const prefix = url.searchParams.get('prefix') ?? '';
    const maxKeys = Math.min(Number(url.searchParams.get('max-keys') ?? '1000'), this.#options.maxKeys ?? 1000);
    const encode = url.searchParams.get('encoding-type') === 'url';
    const after = url.searchParams.get('continuation-token');
    const keys = this.keys().filter((key) => key.startsWith(prefix) && (after === null || byUtf8(key, after) > 0));
    const page = keys.slice(0, maxKeys);
    const truncated = keys.length > page.length;
    const contents = page
      .map((key) => {
        const object = this.#objects.get(key) as StoredObject;
        const shown = encode ? encodeURIComponent(key).replace(/%20/g, '+') : escapeXml(key);
        return `<Contents><Key>${shown}</Key><LastModified>${object.at.toISOString()}</LastModified><Size>${object.bytes.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      })
      .join('');
    const next = truncated ? `<NextContinuationToken>${escapeXml(page.at(-1) ?? '')}</NextContinuationToken>` : '';
    return xml(
      200,
      `<ListBucketResult><Name>${this.#options.bucket}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${contents}${next}</ListBucketResult>`,
    );
  }

  #deleteObjects(request: Request, body: Uint8Array): Response {
    const md5 = request.headers.get('content-md5');
    if (md5 === null || md5 !== createHash('md5').update(body).digest('base64')) {
      return xmlError(400, 'InvalidDigest', request.method);
    }
    const text = new TextDecoder().decode(body);
    const keys = [...text.matchAll(/<Key>(.*?)<\/Key>/g)].map((match) => unescapeXml(match[1] ?? ''));
    if (keys.length > 1000) return xmlError(400, 'MalformedXML', request.method);
    const results = keys.map((key) => {
      if (this.#deleteFailures.delete(key)) {
        return `<Error><Key>${escapeXml(key)}</Key><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>`;
      }
      this.#objects.delete(key);
      return `<Deleted><Key>${escapeXml(key)}</Key></Deleted>`;
    });
    return xml(200, `<DeleteResult>${results.join('')}</DeleteResult>`);
  }

  /** Checks the request's SigV4 signature, header or query, and its time. Null when it passes. */
  #verify(request: Request, url: URL, body: Uint8Array): Response | null {
    const method = request.method;
    const presigned = url.searchParams.has('X-Amz-Signature');
    let credential: string;
    let signedHeaders: string;
    let signature: string;
    let datetime: string;
    if (presigned) {
      if (url.searchParams.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256')
        return xmlError(400, 'AuthorizationQueryParametersError', method);
      credential = url.searchParams.get('X-Amz-Credential') ?? '';
      signedHeaders = url.searchParams.get('X-Amz-SignedHeaders') ?? '';
      signature = url.searchParams.get('X-Amz-Signature') ?? '';
      datetime = url.searchParams.get('X-Amz-Date') ?? '';
    } else {
      const header = request.headers.get('authorization') ?? '';
      const match = /^AWS4-HMAC-SHA256 Credential=([^,]+), ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]+)$/.exec(
        header,
      );
      if (match === null) return xmlError(403, 'AccessDenied', method);
      credential = match[1] ?? '';
      signedHeaders = match[2] ?? '';
      signature = match[3] ?? '';
      datetime = request.headers.get('x-amz-date') ?? '';
    }
    const [accessKeyId, day, region, service, terminator] = credential.split('/');
    if (accessKeyId !== this.#options.accessKeyId) return xmlError(403, 'InvalidAccessKeyId', method);
    if (
      day !== datetime.slice(0, 8) ||
      region !== this.#options.region ||
      service !== 's3' ||
      terminator !== 'aws4_request'
    ) {
      return xmlError(403, 'SignatureDoesNotMatch', method);
    }
    const signedAt = parseAmzDate(datetime);
    if (signedAt === null) return xmlError(403, 'AccessDenied', method);
    const now = this.#options.now().getTime();
    if (presigned) {
      const expires = Number(url.searchParams.get('X-Amz-Expires') ?? Number.NaN);
      if (!Number.isSafeInteger(expires) || expires < 1 || expires > MAX_TTL_SECONDS) {
        return xmlError(400, 'AuthorizationQueryParametersError', method);
      }
      if (now > signedAt + expires * 1000) return xmlError(403, 'AccessDenied', method, 'Request has expired');
    } else if (Math.abs(now - signedAt) > MAX_SKEW_MS) {
      return xmlError(403, 'RequestTimeTooSkewed', method);
    }

    let payloadHash: string;
    if (presigned) {
      payloadHash = 'UNSIGNED-PAYLOAD';
    } else {
      payloadHash = request.headers.get('x-amz-content-sha256') ?? '';
      if (payloadHash === '') return xmlError(400, 'InvalidRequest', method);
      if (payloadHash !== 'UNSIGNED-PAYLOAD' && payloadHash !== sha256Hex(body)) {
        return xmlError(400, 'XAmzContentSHA256Mismatch', method);
      }
    }
    const names = signedHeaders.split(';');
    if (!names.includes('host')) return xmlError(403, 'SignatureDoesNotMatch', method);
    const canonicalHeaders = names
      .map(
        (name) =>
          `${name}:${name === 'host' ? url.host : (request.headers.get(name) ?? '').trim().replace(/\s+/g, ' ')}\n`,
      )
      .join('');
    const canonicalQuery = [...url.searchParams]
      .filter(([name]) => name !== 'X-Amz-Signature')
      .map(([name, value]) => [rfc3986(name), rfc3986(value)] as const)
      .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join('&');
    const canonicalRequest = [method, url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join(
      '\n',
    );
    const scope = `${day}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', datetime, scope, sha256Hex(canonicalRequest)].join('\n');
    let key = hmac(`AWS4${this.#options.secretAccessKey}`, day ?? '');
    key = hmac(key, region ?? '');
    key = hmac(key, 's3');
    key = hmac(key, 'aws4_request');
    const expected = createHmac('sha256', key).update(stringToSign).digest('hex');
    return expected === signature ? null : xmlError(403, 'SignatureDoesNotMatch', method);
  }
}

function xml(status: number, body: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    status,
    headers: { 'content-type': 'application/xml' },
  });
}

/** An S3 error answer; a HEAD gets the status alone, as S3 sends it. */
function xmlError(status: number, code: string, method: string, message = code): Response {
  if (method === 'HEAD') return new Response(null, { status });
  return xml(status, `<Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`);
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function md5Hex(data: Uint8Array): string {
  return createHash('md5').update(data).digest('hex');
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function parseAmzDate(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (match === null) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  return Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 0, h ?? 0, mi ?? 0, s ?? 0);
}

/** S3 lists keys in UTF-8 byte order. */
function byUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Requests held without an answer. Node lets a Request whose signal follows the caller's be garbage
 * collected, and the abort then never reaches it, so the fake keeps each one until it is aborted.
 */
const held = new Set<Request>();

/** No answer: holds the request until the client gives up on it, then fails as `fetch` does. */
function hangUntilAborted(request: Request): Promise<Response> {
  held.add(request);
  return new Promise<Response>((_, reject) => {
    const abort = (): void => {
      held.delete(request);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (request.signal.aborted) abort();
    else request.signal.addEventListener('abort', abort, { once: true });
  });
}
