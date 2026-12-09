// What the embedding adapters share: one JSON request with a time limit, failures read into a
// VendorError (7.3; Q6, Q194), batches, and unit-length vectors (Q82). `embed-openai`, `embed-cohere`
// and `embed-voyage` each hold the same copy of this file (QUESTIONS.md Q1): adapters may import no
// other Voice package but the contracts, core and the test API.

import {
  EMBEDDING_DIMENSIONS,
  failureKindForStatus,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';

/** The `fetch` an adapter sends its requests with; tests pass their vendor fake's. */
export type Fetch = (request: Request) => Promise<Response>;

/** A vendor's error answer: its status, its parsed body (or null), and the Retry-After header. */
export interface ErrorAnswer {
  status: number;
  body: unknown;
}

/** Reads a vendor's error answer into a failure kind; null leaves it to the status. */
export type Classify = (answer: ErrorAnswer) => VendorFailureKind | null;

export interface JsonRequest {
  adapter: string;
  fetch: Fetch;
  timeoutMs: number;
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  classify: Classify;
}

/** Sends one request and returns its JSON body; throws a VendorError on any failure. */
export async function requestJson(request: JsonRequest): Promise<unknown> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);
  const fail = (
    kind: VendorFailureKind,
    message: string,
    extra: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) => new VendorError({ kind, adapter: request.adapter, message: `${request.adapter}: ${message}`, ...extra });
  try {
    let response: Response;
    try {
      response = await request.fetch(
        new Request(request.url, {
          method: request.method,
          headers: {
            ...request.headers,
            ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          signal: controller.signal,
        }),
      );
    } catch (cause) {
      if (timedOut) throw fail('timeout', `no answer within ${request.timeoutMs} ms`, { cause });
      throw fail('unavailable', 'the request failed before an answer', { cause });
    }
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw fail(timedOut ? 'timeout' : 'unavailable', 'the answer stopped arriving', { cause });
    }
    const body = parse(text);
    if (!response.ok) {
      const kind = request.classify({ status: response.status, body }) ?? failureKindForStatus(response.status);
      const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
      throw fail(
        kind,
        `${request.method} ${new URL(request.url).pathname} answered ${response.status}${errorLabel(body)}`,
        {
          status: response.status,
          ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
        },
      );
    }
    if (body === null) throw fail('unavailable', 'the answer was not JSON', { status: response.status });
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A short label from an error body, such as ` (insufficient_quota)`: a code or type, never the message. */
function errorLabel(body: unknown): string {
  const error = field(body, 'error');
  const code = field(error, 'code') ?? field(error, 'type') ?? field(body, 'code');
  return typeof code === 'string' && /^[\w.-]{1,64}$/.test(code) ? ` (${code})` : '';
}

/** A property of an object, or undefined. */
export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/** Every string a JSON error body holds, lower-cased, for reading what it says (Q194). */
export function wordsOf(body: unknown): string {
  const found: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (typeof value === 'string') found.push(value.toLowerCase());
    else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
    else if (typeof value === 'object' && value !== null)
      for (const item of Object.values(value)) walk(item, depth + 1);
  };
  walk(body, 0);
  return found.join(' ');
}

/**
 * Splits texts into requests of at most `maxCount` texts and about `maxChars` characters, in order.
 * A single text longer than `maxChars` goes alone: the vendor truncates or refuses it.
 */
export function batches(texts: readonly string[], maxCount: number, maxChars: number): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const text of texts) {
    if (current.length > 0 && (current.length >= maxCount || chars + text.length > maxChars)) {
      out.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/**
 * Checks a vector the vendor returned and scales it to unit length (Q82). A vector of the wrong
 * length, with a value that isn't a finite number, or of length zero is the vendor's fault.
 */
export function unitVector(value: unknown, adapter: string): number[] {
  if (!Array.isArray(value) || value.length !== EMBEDDING_DIMENSIONS) {
    throw new VendorError({
      kind: 'unavailable',
      adapter,
      message: `${adapter}: a vector did not have ${EMBEDDING_DIMENSIONS} numbers`,
    });
  }
  let sum = 0;
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      throw new VendorError({
        kind: 'unavailable',
        adapter,
        message: `${adapter}: a vector held a value that is not a number`,
      });
    }
    sum += item * item;
  }
  const norm = Math.sqrt(sum);
  if (norm === 0)
    throw new VendorError({ kind: 'unavailable', adapter, message: `${adapter}: a vector was all zeros` });
  return (value as number[]).map((item) => item / norm);
}
