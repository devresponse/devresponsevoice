// Twilio's REST APIs with plain fetch (10.2): HTTP Basic with the credential's API key, form-encoded
// requests, JSON answers, and every failure read into a VendorError (7.3; contracts Q6, Q194).
// Hosts and paths as Twilio's API reference gives them (December 2026).

import {
  failureKindForStatus,
  type TwilioCredential,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';

/** The `fetch` the adapter sends its requests with; tests pass their vendor fake's. */
export type Fetch = (request: Request) => Promise<Response>;

export const TWILIO_API = 'https://api.twilio.com/2010-04-01';
export const TWILIO_TRUNKING = 'https://trunking.twilio.com/v1';
export const TWILIO_VOICE = 'https://voice.twilio.com/v1';

export const ADAPTER_ID = 'twilio';

/** Form parameters; an array sends the name once per value (StatusCallbackEvent). */
export type Params = Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;

export function encodeParams(params: Params): string {
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value as readonly string[]) out.append(name, item);
    else out.append(name, String(value));
  }
  return out.toString();
}

/**
 * Twilio error codes that mean the account can't be used, whatever the HTTP status (Q6, Q194):
 * 20005 "Account not active" (suspended or unpaid). A closed account is refused as `auth`.
 */
const QUOTA_CODES = new Set([20005]);
/** Twilio's own "too many requests" code, whatever the status. */
const RATE_LIMIT_CODES = new Set([20429]);

/** A property of an object, or undefined. */
export function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

export function stringField(value: unknown, name: string): string | null {
  const found = field(value, name);
  return typeof found === 'string' ? found : null;
}

/** Twilio's numeric error code from an error body, or null. */
export function errorCode(body: unknown): number | null {
  const code = field(body, 'code');
  if (typeof code === 'number' && Number.isInteger(code)) return code;
  if (typeof code === 'string' && /^\d+$/.test(code)) return Number(code);
  return null;
}

/** Reads Twilio's error body into a failure kind: the meaning decides, then the status (Q194). */
export function failureKindOf(status: number, body: unknown): VendorFailureKind {
  const code = errorCode(body);
  if (code !== null && QUOTA_CODES.has(code)) return 'quota';
  if (code !== null && RATE_LIMIT_CODES.has(code)) return 'rate_limited';
  const message = (stringField(body, 'message') ?? '').toLowerCase();
  if (/\b(suspended|insufficient funds|account (is )?not active)\b/.test(message)) return 'quota';
  return failureKindForStatus(status);
}

export function vendorError(
  kind: VendorFailureKind,
  message: string,
  extra: { status?: number; retryAfterMs?: number; cause?: unknown } = {},
): VendorError {
  return new VendorError({ kind, adapter: ADAPTER_ID, message: `${ADAPTER_ID}: ${message}`, ...extra });
}

/** A failed request: the VendorError and, for a Twilio error answer, its code. */
export class TwilioRequestError extends VendorError {
  readonly code: number | null;
  constructor(error: VendorError, code: number | null) {
    super({
      kind: error.kind,
      adapter: error.adapter,
      message: error.message,
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
    this.code = code;
  }
}

/** One account's REST client: the credential's API key, a time limit per request. */
export class TwilioClient {
  readonly credential: TwilioCredential;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;
  readonly #authorization: string;

  constructor(credential: TwilioCredential, fetchImpl: Fetch, timeoutMs: number) {
    this.credential = credential;
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#authorization = `Basic ${btoa(`${credential.apiKeySid}:${credential.apiKeySecret.reveal()}`)}`;
  }

  /** `https://api.twilio.com/2010-04-01/Accounts/{sid}` */
  get account(): string {
    return `${TWILIO_API}/Accounts/${encodeURIComponent(this.credential.accountSid)}`;
  }

  get(url: string, query: Params = {}): Promise<unknown> {
    const qs = encodeParams(query);
    return this.#send('GET', qs === '' ? url : `${url}?${qs}`);
  }

  post(url: string, params: Params = {}): Promise<unknown> {
    return this.#send('POST', url, encodeParams(params));
  }

  delete(url: string): Promise<unknown> {
    return this.#send('DELETE', url);
  }

  /** Every item of a paged list, following `next_page_url` (Trunking) or `next_page_uri` (2010 API). */
  async list(url: string, key: string, query: Params = {}): Promise<unknown[]> {
    const items: unknown[] = [];
    let page: unknown = await this.get(url, query);
    for (let pages = 0; pages < 100; pages++) {
      const found = field(page, key);
      if (Array.isArray(found)) items.push(...found);
      const next =
        stringField(field(page, 'meta'), 'next_page_url') ?? nextFromUri(url, stringField(page, 'next_page_uri'));
      if (next === null) return items;
      page = await this.#send('GET', next);
    }
    return items;
  }

  async #send(method: 'GET' | 'POST' | 'DELETE', url: string, body?: string): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const path = new URL(url).pathname;
    try {
      // The time limit holds whether or not the fetch honours the signal: a Request copies the signal
      // and links it weakly on Node 24, so a fetch that waits on `request.signal` may never see the abort.
      const aborted = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      aborted.catch(() => {});
      let response: Response;
      try {
        response = await Promise.race([
          this.#fetch(
            new Request(url, {
              method,
              headers: {
                authorization: this.#authorization,
                accept: 'application/json',
                ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
              },
              ...(body === undefined ? {} : { body }),
              signal: controller.signal,
            }),
          ),
          aborted,
        ]);
      } catch (cause) {
        if (timedOut)
          throw vendorError('timeout', `${method} ${path}: no answer within ${this.#timeoutMs} ms`, { cause });
        throw vendorError('unavailable', `${method} ${path}: the request failed before an answer`, { cause });
      }
      let text: string;
      try {
        text = await Promise.race([response.text(), aborted]);
      } catch (cause) {
        throw vendorError(timedOut ? 'timeout' : 'unavailable', `${method} ${path}: the answer stopped arriving`, {
          cause,
        });
      }
      const parsed = parse(text);
      if (!response.ok) {
        const code = errorCode(parsed);
        const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
        throw new TwilioRequestError(
          vendorError(
            failureKindOf(response.status, parsed),
            `${method} ${path} answered ${response.status}${code === null ? '' : ` (Twilio error ${code})`}`,
            {
              status: response.status,
              ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
            },
          ),
          code,
        );
      }
      if (text === '') return null;
      if (parsed === null) throw vendorError('unavailable', `${method} ${path}: the answer was not JSON`);
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }
}

function nextFromUri(base: string, uri: string | null): string | null {
  if (uri === null || uri === '') return null;
  // The 2010 API gives the next page as a path from its host: `/2010-04-01/Accounts/…`.
  return new URL(uri, new URL(base).origin).toString();
}

function parse(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
