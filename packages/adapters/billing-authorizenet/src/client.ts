// Authorize.net's JSON API over `fetch`: one address, where each request is an object named after what it
// asks. The API is XML underneath, so the parts of a request go in the order its schema has them. It
// answers 200 also when it refuses, with codes of its own, which are read into a VendorError here.

import { failureKindForStatus, type Secret, VendorError, type VendorFailureKind } from '@devresponse/voice-contracts';

/** The `fetch` the adapter sends its requests with; tests pass their fake's. */
export type Fetch = (request: Request) => Promise<Response>;

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const AUTHORIZENET_ID = 'authorizenet';
const DEFAULT_TIMEOUT_MS = 30_000;

export interface ClientSettings {
  loginId: string | undefined;
  transactionKey: Secret | undefined;
  mode: 'test' | 'live';
  /** Default: the address of the API of `mode`. */
  apiUrl?: string | undefined;
  /** Default: the global `fetch`. */
  fetch?: Fetch | undefined;
  /** Milliseconds to wait for each request's answer. Default 30,000: a card charge takes several. */
  timeoutMs?: number | undefined;
}

const API_URLS = {
  test: 'https://apitest.authorize.net/xml/v1/request.api',
  live: 'https://api.authorize.net/xml/v1/request.api',
} as const;

/** The codes whose kind isn't `invalid_request`: "the request is wrong" is what most of them mean. */
const CODES: ReadonlyMap<string, VendorFailureKind> = new Map([
  // "An error occurred during processing. Please try again.", a busy server, maintenance.
  ...['E00001', 'E00053', 'E00062', 'E00063', 'E00104'].map((code) => [code, 'unavailable'] as const),
  ['E00049', 'timeout'],
  ...['E00005', 'E00006', 'E00007', 'E00010', 'E00011', 'E00059', 'E00064'].map((code) => [code, 'auth'] as const),
  // "The account or API user is inactive."
  ['E00008', 'quota'],
  ...['E00035', 'E00040', 'E00098'].map((code) => [code, 'not_found'] as const),
]);

/** A request Authorize.net refused, by the code it gave. Its words, which may quote the request, stay out. */
export class AuthorizeNetError extends VendorError {
  readonly code: string;
  /** The ID its words name: a duplicate record's. */
  readonly names: string | null;

  constructor(kind: VendorFailureKind, request: string, code: string, names: string | null = null) {
    super({ kind, adapter: AUTHORIZENET_ID, message: `${AUTHORIZENET_ID}: ${request} answered ${code}` });
    this.code = code;
    this.names = names;
  }
}

interface Answer {
  messages?: { resultCode?: string; message?: ReadonlyArray<{ code?: string; text?: string }> };
}

export class AuthorizeNetClient {
  readonly #settings: ClientSettings;

  constructor(settings: ClientSettings) {
    this.#settings = settings;
  }

  /**
   * Sends one request, such as `getTransactionDetailsRequest`, and answers what it was told. With `keep`,
   * an answer that says no comes back too when it has that part, which says why.
   */
  async send<T>(name: string, parts: Readonly<Record<string, unknown>> = {}, keep?: string): Promise<T> {
    const { loginId, transactionKey, mode } = this.#settings;
    const key = transactionKey?.reveal();
    if (loginId === undefined || key === undefined) {
      throw this.#fail('auth', 'AUTHORIZENET_API_LOGIN_ID or AUTHORIZENET_TRANSACTION_KEY is not set');
    }
    const body = { [name]: { merchantAuthentication: { name: loginId, transactionKey: key }, ...parts } };
    const { response, text } = await this.#post(this.#settings.apiUrl ?? API_URLS[mode], JSON.stringify(body));
    if (!response.ok) {
      const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
      throw new VendorError({
        kind: failureKindForStatus(response.status),
        adapter: AUTHORIZENET_ID,
        message: `${AUTHORIZENET_ID}: ${name} answered ${response.status}`,
        status: response.status,
        ...(retryAfter >= 0 ? { retryAfterMs: retryAfter * 1_000 } : {}),
      });
    }
    const answer = parse(text);
    if (answer === null) throw this.#fail('unavailable', `${name}'s answer was not JSON`);
    if (answer.messages?.resultCode === 'Ok') return answer as T;
    if (keep !== undefined && Object.hasOwn(answer, keep)) return answer as T;
    const said = answer.messages?.message?.[0];
    const code = /^[A-Z]\d{5}$/.test(said?.code ?? '') ? (said?.code as string) : 'an error without a code';
    const names = /\bID (\d{1,20})\b/.exec(said?.text ?? '')?.[1] ?? null;
    throw new AuthorizeNetError(CODES.get(code) ?? 'invalid_request', name, code, names);
  }

  async #post(url: string, body: string): Promise<{ response: Response; text: string }> {
    const timeoutMs = this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await (this.#settings.fetch ?? fetch)(
        new Request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: controller.signal,
        }),
      );
      return { response, text: await response.text() };
    } catch (cause) {
      if (timedOut) throw this.#fail('timeout', `no answer within ${timeoutMs} ms`, cause);
      throw this.#fail('unavailable', 'the request failed before an answer', cause);
    } finally {
      clearTimeout(timer);
    }
  }

  #fail(kind: VendorFailureKind, message: string, cause?: unknown): VendorError {
    return new VendorError({ kind, adapter: AUTHORIZENET_ID, message: `${AUTHORIZENET_ID}: ${message}`, cause });
  }
}

/** The answer; it starts with a byte order mark, which JSON doesn't allow. */
function parse(text: string): Answer | null {
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return typeof value === 'object' && value !== null ? value : null;
  } catch {
    return null;
  }
}
