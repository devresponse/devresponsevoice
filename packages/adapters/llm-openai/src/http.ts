// What the email and LLM adapters share: one JSON request with a time limit, and failures read into
// a VendorError (7.3; Q6, Q194). `email-ses`, `email-postmark`, `llm-openai` and `llm-anthropic` each
// hold the same copy of this file (QUESTIONS.md Q1): adapters may import no other Voice package but
// the contracts, core and the test API.

import { failureKindForStatus, VendorError, type VendorFailureKind } from '@devresponse/voice-contracts';

/** The `fetch` an adapter sends its requests with; tests pass their vendor fake's. */
export type Fetch = (request: Request) => Promise<Response>;

/** A vendor's error answer: its status, its parsed body (or null) and its headers. */
export interface ErrorAnswer {
  status: number;
  body: unknown;
  headers: Headers;
}

/** Reads a vendor's error answer into a failure kind; null leaves it to the status. */
export type Classify = (answer: ErrorAnswer) => VendorFailureKind | null;

/** Adds headers that depend on the whole request, such as an AWS signature. */
export type Sign = (request: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}) => Promise<Record<string, string>>;

export interface JsonRequest {
  adapter: string;
  fetch: Fetch;
  timeoutMs: number;
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  classify: Classify;
  /**
   * A short note on an error answer, added to the VendorError's message in brackets, such as
   * `temperature refused`, so the caller can act on it. It must never carry the vendor's own words,
   * which may quote the request.
   */
  note?: (answer: ErrorAnswer) => string | null;
  sign?: Sign;
}

/** Sends one request and returns its JSON body; throws a VendorError on any failure. */
export async function requestJson(request: JsonRequest): Promise<unknown> {
  const fail = (
    kind: VendorFailureKind,
    message: string,
    extra: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
  ) => new VendorError({ kind, adapter: request.adapter, message: `${request.adapter}: ${message}`, ...extra });
  if (!(request.timeoutMs > 0)) throw fail('invalid_request', 'the time limit must be positive');
  const body = request.body === undefined ? undefined : JSON.stringify(request.body);
  let headers: Record<string, string> = {
    accept: 'application/json',
    ...request.headers,
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  };
  if (request.sign !== undefined) {
    headers = await request.sign({ method: request.method, url: request.url, headers, body });
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);
  try {
    let response: Response;
    try {
      response = await request.fetch(
        new Request(request.url, {
          method: request.method,
          headers,
          ...(body === undefined ? {} : { body }),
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
    const parsed = parse(text);
    if (!response.ok) {
      const kind =
        request.classify({ status: response.status, body: parsed, headers: response.headers }) ??
        failureKindForStatus(response.status);
      const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
      const note = request.note?.({ status: response.status, body: parsed, headers: response.headers }) ?? null;
      throw fail(
        kind,
        `${request.method} ${new URL(request.url).pathname} answered ${response.status}${errorLabel(parsed, response.headers)}${note === null ? '' : ` [${note}]`}`,
        {
          status: response.status,
          ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
        },
      );
    }
    if (parsed === null) throw fail('unavailable', 'the answer was not JSON', { status: response.status });
    return parsed;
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

/** A short label from an error, such as ` (insufficient_quota)`: a code or type, never the message. */
function errorLabel(body: unknown, headers: Headers): string {
  const error = field(body, 'error');
  const code =
    field(error, 'code') ??
    field(error, 'type') ??
    field(body, 'code') ??
    field(body, 'ErrorCode') ??
    field(body, '__type') ??
    headers.get('x-amzn-errortype');
  const text = typeof code === 'number' ? String(code) : code;
  if (typeof text !== 'string' || !/^[\w.:#-]{1,96}$/.test(text)) return '';
  // The parameter a request was refused for, such as `temperature`: a name, never a value.
  const param = field(error, 'param');
  return typeof param === 'string' && /^[\w.[\]-]{1,64}$/.test(param) ? ` (${text}: ${param})` : ` (${text})`;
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

/** A base URL without its trailing slashes (a loop, not a regular expression: CodeQL). */
export function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}
