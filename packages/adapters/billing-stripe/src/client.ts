// Stripe's REST API over `fetch`: one form-encoded request with a time limit, and failures read into a
// VendorError. Every request names the version of the API this adapter was written against, so a change
// of the account's own version changes nothing here.

import { failureKindForStatus, type Secret, VendorError, type VendorFailureKind } from '@devresponse/voice-contracts';

/** The `fetch` the adapter sends its requests with; tests pass their fake's. */
export type Fetch = (request: Request) => Promise<Response>;

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const STRIPE_ID = 'stripe';
/** The API version the types in objects.ts are of. */
export const STRIPE_VERSION = '2026-12-16.endive';
const DEFAULT_TIMEOUT_MS = 20_000;

/** A parameter, as Stripe's form encoding nests it: `items[0][price]=…`. An empty string unsets one. */
export type Param = string | number | boolean | null | undefined | Date | readonly Param[] | { [name: string]: Param };
export type Params = Record<string, Param>;

export interface ClientSettings {
  secretKey: Secret | undefined;
  /** Default `https://api.stripe.com`. */
  baseUrl?: string | undefined;
  /** Default: the global `fetch`. */
  fetch?: Fetch | undefined;
  /** Milliseconds to wait for each request's answer. Default 20,000: a card charge takes several. */
  timeoutMs?: number | undefined;
}

/** What Stripe said about a request it refused: its codes, which name no person. */
export interface Refusal {
  status: number;
  type: string | null;
  code: string | null;
  declineCode: string | null;
}

/** Codes that mean something else than their status says (QUESTIONS.md Q7). */
const CODES: ReadonlyMap<string, VendorFailureKind> = new Map([
  // The account can't take payments: it isn't activated, or Stripe restricted or closed it.
  ['account_closed', 'quota'],
  ['account_invalid', 'quota'],
  ['charge_disabled', 'quota'],
  ['testmode_charges_only', 'quota'],
  // The same request is being worked on, or the same record: a job tries again later.
  ['idempotency_key_in_use', 'rate_limited'],
  ['lock_timeout', 'rate_limited'],
  ['rate_limit', 'rate_limited'],
  ['resource_missing', 'not_found'],
]);

export class StripeError extends VendorError {
  readonly refusal: Refusal;

  constructor(kind: VendorFailureKind, message: string, refusal: Refusal, retryAfterMs?: number) {
    super({
      kind,
      adapter: STRIPE_ID,
      message,
      status: refusal.status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
    this.refusal = refusal;
  }
}

export class StripeClient {
  readonly #settings: ClientSettings;
  readonly #baseUrl: string;

  constructor(settings: ClientSettings) {
    this.#settings = settings;
    this.#baseUrl = settings.baseUrl ?? 'https://api.stripe.com';
  }

  get<T>(path: string, params: Params = {}): Promise<T> {
    return this.#send<T>('GET', path, params, null);
  }

  /** `idempotencyKey`: the same key again answers what the first request did, for at least a day. */
  post<T>(path: string, params: Params = {}, idempotencyKey: string | null = null): Promise<T> {
    return this.#send<T>('POST', path, params, idempotencyKey);
  }

  delete<T>(path: string, params: Params = {}): Promise<T> {
    return this.#send<T>('DELETE', path, params, null);
  }

  /** The object, or null when Stripe has none with this ID. */
  async find<T>(path: string, params: Params = {}): Promise<T | null> {
    try {
      const found = await this.get<T & { deleted?: boolean }>(path, params);
      return found.deleted === true ? null : found;
    } catch (error) {
      if (error instanceof StripeError && error.kind === 'not_found') return null;
      throw error;
    }
  }

  /** Every object of a list, page by page. */
  async list<T extends { id: string }>(path: string, params: Params = {}): Promise<T[]> {
    const found: T[] = [];
    for (;;) {
      const after = found.at(-1)?.id;
      const page = await this.get<{ data: T[]; has_more: boolean }>(path, {
        ...params,
        limit: 100,
        ...(after === undefined ? {} : { starting_after: after }),
      });
      found.push(...page.data);
      if (!page.has_more || page.data.length === 0) return found;
    }
  }

  async #send<T>(method: string, path: string, params: Params, idempotencyKey: string | null): Promise<T> {
    const fail = (kind: VendorFailureKind, message: string, cause?: unknown) =>
      new VendorError({ kind, adapter: STRIPE_ID, message: `${STRIPE_ID}: ${message}`, cause });
    const key = this.#settings.secretKey?.reveal();
    if (key === undefined) throw fail('auth', 'STRIPE_SECRET_KEY is not set');
    const form = encodeParams(params);
    const inUrl = method === 'GET' && form !== '';
    const timeoutMs = this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      let response: Response;
      let text: string;
      try {
        response = await (this.#settings.fetch ?? fetch)(
          new Request(`${this.#baseUrl}${path}${inUrl ? `?${form}` : ''}`, {
            method,
            headers: {
              authorization: `Bearer ${key}`,
              'stripe-version': STRIPE_VERSION,
              ...(method === 'GET' ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
              ...(idempotencyKey === null ? {} : { 'idempotency-key': idempotencyKey }),
            },
            ...(method === 'GET' ? {} : { body: form }),
            signal: controller.signal,
          }),
        );
        text = await response.text();
      } catch (cause) {
        if (timedOut) throw fail('timeout', `no answer within ${timeoutMs} ms`, cause);
        throw fail('unavailable', 'the request failed before an answer', cause);
      }
      const body = parse(text);
      if (!response.ok) throw refused(method, path, response, body);
      if (body === null) throw fail('unavailable', 'the answer was not JSON');
      return body as T;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Stripe's refusal as an error that names its codes, never its words, which may quote the request. */
function refused(method: string, path: string, response: Response, body: unknown): StripeError {
  const error = (body as { error?: Record<string, unknown> } | null)?.error ?? {};
  const word = (name: string): string | null => {
    const value = error[name];
    return typeof value === 'string' && /^[\w.[\]-]{1,96}$/.test(value) ? value : null;
  };
  const refusal: Refusal = {
    status: response.status,
    type: word('type'),
    code: word('code'),
    declineCode: word('decline_code'),
  };
  const kind =
    (refusal.code === null ? undefined : CODES.get(refusal.code)) ??
    // A declined card is about the customer's card, never about our account.
    (refusal.type === 'card_error' ? 'invalid_request' : failureKindForStatus(response.status));
  const said = [refusal.code ?? refusal.type, refusal.declineCode, word('param')].filter((item) => item !== null);
  const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
  return new StripeError(
    kind,
    `${STRIPE_ID}: ${method} ${path.replace(/_[A-Za-z0-9]{8,}/g, '_…')} answered ${response.status}${said.length === 0 ? '' : ` (${said.join(', ')})`}`,
    refusal,
    Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1_000 : undefined,
  );
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Parameters as Stripe reads them: nested names in brackets, dates as whole seconds since the epoch. */
export function encodeParams(params: Params): string {
  const form = new URLSearchParams();
  const add = (name: string, value: Param): void => {
    if (value === undefined || value === null) return;
    if (value instanceof Date) form.append(name, String(Math.floor(value.getTime() / 1_000)));
    else if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) add(`${name}[${index}]`, item);
    } else if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) add(`${name}[${key}]`, item);
    } else form.append(name, String(value));
  };
  for (const [name, value] of Object.entries(params)) add(name, value);
  return form.toString();
}
