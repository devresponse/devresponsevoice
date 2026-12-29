// OpenAI requests with a time limit, and OpenAI's failures read into a VendorError (7.3; contracts
// QUESTIONS.md Q6, Q80, Q194). Plain `fetch`, so the same code runs on Bun and Node 24.

import { failureKindForStatus, VendorError, type VendorFailureKind } from '@devresponse/voice-contracts';

/** The adapter's ID (`EngineId`), as `ops.vendor_bindings` and every VendorError name it. */
export const GPT_LIVE_ID = 'gpt-live';

/** The `fetch` the adapter sends its requests with; tests pass their vendor fake's. */
export type Fetch = (request: Request) => Promise<Response>;

/**
 * Error codes and types that mean the account can't be used, whatever the status: an exhausted quota,
 * a billing limit, an inactive account (Q6, Q194). The same list as the OpenAI embedder's.
 */
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'access_terminated',
]);

/** A property of an object, or undefined. */
export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/** A string property, or undefined. */
export function text(value: unknown, ...path: string[]): string | undefined {
  let at = value;
  for (const name of path) at = field(at, name);
  return typeof at === 'string' ? at : undefined;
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

/** Whether OpenAI's error body says the account can't be used: `quota`, whatever the status (Q6, Q194). */
export function isQuotaError(status: number, body: unknown): boolean {
  const error = field(body, 'error');
  const code = field(error, 'code');
  const type = field(error, 'type');
  if ((typeof code === 'string' && QUOTA_CODES.has(code)) || (typeof type === 'string' && QUOTA_CODES.has(type))) {
    return true;
  }
  return status === 429 && /exceeded your current quota|billing details/.test(wordsOf(body));
}

/** The failure kind of an error answer: the body first, then the status (Q194). */
export function failureKindOf(status: number, body: unknown): VendorFailureKind {
  return isQuotaError(status, body) ? 'quota' : failureKindForStatus(status);
}

/** A short label from an error body, such as ` (insufficient_quota)`: a code or type, never the message. */
export function errorLabel(body: unknown): string {
  const error = field(body, 'error');
  const code = field(error, 'code') ?? field(error, 'type') ?? field(body, 'code');
  return typeof code === 'string' && /^[\w.-]{1,64}$/.test(code) ? ` (${code})` : '';
}

export function vendorError(
  kind: VendorFailureKind,
  message: string,
  extra: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
): VendorError {
  return new VendorError({ kind, adapter: GPT_LIVE_ID, message: `${GPT_LIVE_ID}: ${message}`, ...extra });
}

/** Retry-After in milliseconds, when the answer has one in seconds. */
export function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null || header.trim() === '') return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
}

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export interface VendorRequest {
  fetch: Fetch;
  timeoutMs: number;
  method: 'GET' | 'POST';
  url: string;
  apiKey: string;
  body?: unknown;
  /**
   * Statuses the caller reads itself instead of failing, such as the recording's 404 while it is being
   * prepared. Their answer is returned with its body unread.
   */
  allow?: (status: number) => boolean;
}

/**
 * Sends one request and returns the answer once its status is OK (or allowed), with the body unread
 * and the time limit cleared once the body has been read or cancelled. Throws a VendorError on every
 * failure: a timeout, a lost connection, or an error answer (7.3). Never retried here: a retried
 * `POST /live/sessions` places a second call (OpenAI's reference).
 */
export async function vendorRequest(request: VendorRequest): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);
  const path = new URL(request.url).pathname;
  let response: Response;
  try {
    response = await request.fetch(
      new Request(request.url, {
        method: request.method,
        headers: {
          authorization: `Bearer ${request.apiKey}`,
          ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: controller.signal,
      }),
    );
  } catch (cause) {
    clearTimeout(timer);
    if (timedOut) throw vendorError('timeout', `${request.method} ${path}: no answer within ${request.timeoutMs} ms`);
    throw vendorError('unavailable', `${request.method} ${path} failed before an answer`, { cause });
  }
  if (response.ok || request.allow?.(response.status) === true) {
    // The caller reads the body; the time limit stays on until it is read, then the timer is cleared.
    return withTimerCleared(response, timer);
  }
  let body: unknown = null;
  try {
    body = parseJson(await response.text());
  } catch {
    // An error answer whose body stopped arriving: its status still says what failed.
  } finally {
    clearTimeout(timer);
  }
  const wait = retryAfterMs(response);
  throw vendorError(
    failureKindOf(response.status, body),
    `${request.method} ${path} answered ${response.status}${errorLabel(body)}`,
    { status: response.status, ...(wait === undefined ? {} : { retryAfterMs: wait }) },
  );
}

/** The answer, with the request's timer cleared once its body is read to the end, fails or is cancelled. */
function withTimerCleared(response: Response, timer: ReturnType<typeof setTimeout>): Response {
  const body = response.body;
  if (body === null) {
    clearTimeout(timer);
    return response;
  }
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clearTimeout(timer);
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        clearTimeout(timer);
        controller.error(error);
      }
    },
    async cancel(reason) {
      clearTimeout(timer);
      await reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Reads an answer's body as JSON; an answer that isn't JSON is the vendor's fault. */
export async function readJson(response: Response, what: string): Promise<unknown> {
  let body: string;
  try {
    body = await response.text();
  } catch (cause) {
    throw vendorError('unavailable', `${what}: the answer stopped arriving`, { cause });
  }
  if (body.trim() === '') return null;
  const parsed = parseJson(body);
  if (parsed === null)
    throw vendorError('unavailable', `${what}: the answer was not JSON`, { status: response.status });
  return parsed;
}

/** Reads and drops an answer's body, so its connection and timer are released. */
export async function drain(response: Response): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // The answer's status already said what happened.
  }
}
