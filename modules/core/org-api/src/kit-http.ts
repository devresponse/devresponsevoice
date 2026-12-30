// Requests to the kit as one of Voice's OAuth clients (design 6.4; contracts `spec/kit-token.json`
// rule 10). The client's ID and secret are exchanged at the kit's `/api/v1/auth/token` with
// `grant_type=client_credentials` and no `resource`, which gives a token for the kit's own API; it is
// sent as a bearer token and renewed before `expires_in` runs out. Each client has its own: the one
// that reads organizations and people (kit-client.ts) and the one that writes plans (plan-roles.ts).
//
// Every failure is a `KitLookupError` naming what failed, never the secret or a person's details. A
// 404 is an answer, which each caller treats as its rule says.

/** A request to the kit that takes longer than this fails (6.4 gives no number: QUESTIONS.md Q2). */
export const KIT_REQUEST_TIMEOUT_MS = 5_000;
/** The token is renewed this long before it expires, so a request never carries one about to lapse. */
export const KIT_TOKEN_RENEW_MARGIN_MS = 60_000;

/** The kit couldn't answer: not configured, unreachable, timed out, refused, or answered something malformed. */
export class KitLookupError extends Error {
  override readonly name = 'KitLookupError';
  /** What failed, as a code for the logs. */
  readonly reason: 'not_configured' | 'unreachable' | 'timeout' | 'token_refused' | 'status' | 'malformed';
  /** The HTTP status, when the kit answered one. */
  readonly status: number | null;

  constructor(reason: KitLookupError['reason'], message: string, status: number | null = null) {
    super(message);
    this.reason = reason;
    this.status = status;
  }
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface KitHttpOptions {
  /** The kit's origin, the API kit's `KIT_URL`. */
  kitUrl: string;
  clientId: string | undefined;
  clientSecret: string | undefined;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Default: the system clock. */
  now?: () => Date;
  timeoutMs?: number;
}

export interface KitHttp {
  /** The kit's JSON answer. `json` is null on a 404; any other status but a 2xx throws. */
  request(path: string, init?: { method: 'PUT'; body: unknown }): Promise<{ status: number; json: unknown }>;
}

/** `client` names the client in messages; `settings` the two settings that hold it. */
export function createKitHttp(options: KitHttpOptions, client: { name: string; settings: string }): KitHttp {
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? KIT_REQUEST_TIMEOUT_MS;
  const origin = withoutTrailingSlashes(options.kitUrl);
  let token: { value: string; renewAt: number } | null = null;
  let pending: Promise<string> | null = null;

  const send = async (path: string, init: RequestInit): Promise<Response> => {
    try {
      return await doFetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new KitLookupError('timeout', `the kit did not answer ${path} within ${timeoutMs} ms`);
      }
      throw new KitLookupError('unreachable', `the kit could not be reached for ${path}`);
    }
  };

  const exchange = async (): Promise<string> => {
    if (options.clientId === undefined || options.clientSecret === undefined) {
      throw new KitLookupError('not_configured', `${client.settings} are not set, so the kit cannot be asked`);
    }
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: options.clientId,
      client_secret: options.clientSecret,
    });
    const res = await send('/api/v1/auth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new KitLookupError('token_refused', `the kit refused the ${client.name} (HTTP ${res.status})`, res.status);
    }
    const json = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (
      json === null ||
      typeof json.access_token !== 'string' ||
      json.access_token === '' ||
      typeof json.expires_in !== 'number' ||
      !(json.expires_in > 0)
    ) {
      throw new KitLookupError('malformed', "the kit's token answer is not one Voice can read");
    }
    const lifetimeMs = json.expires_in * 1000;
    // A short-lived token is renewed at half its life rather than never used.
    const margin = Math.min(KIT_TOKEN_RENEW_MARGIN_MS, lifetimeMs / 2);
    token = { value: json.access_token, renewAt: now().getTime() + lifetimeMs - margin };
    return json.access_token;
  };

  const bearer = async (): Promise<string> => {
    if (token !== null && now().getTime() < token.renewAt) return token.value;
    pending ??= exchange().finally(() => {
      pending = null;
    });
    return pending;
  };

  const authorized = async (path: string, init?: { method: 'PUT'; body: unknown }): Promise<Response> =>
    send(path, {
      method: init?.method ?? 'GET',
      headers: {
        authorization: `Bearer ${await bearer()}`,
        accept: 'application/json',
        ...(init === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init === undefined ? {} : { body: JSON.stringify(init.body) }),
    });

  return {
    async request(path, init) {
      let res = await authorized(path, init);
      if (res.status === 401) {
        // The kit may have revoked or rotated the token before its time: exchange once more.
        await res.body?.cancel();
        token = null;
        res = await authorized(path, init);
      }
      if (res.status === 404) {
        await res.body?.cancel();
        return { status: 404, json: null };
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new KitLookupError('status', `the kit answered HTTP ${res.status} for ${path}`, res.status);
      }
      const json = await res.json().catch(() => {
        throw new KitLookupError('malformed', `the kit's answer for ${path} is not JSON`);
      });
      return { status: res.status, json };
    },
  };
}

/** `url` without the slashes it ends with, trimmed in a loop rather than by a regular expression. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}
