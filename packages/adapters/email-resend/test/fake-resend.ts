// An HTTP-level fake of Resend's Email API for the mailer's tests, built from the API reference:
// `POST /emails` (`from` on a verified domain, `to` as a list of at most 50, `subject`, `text`, `html`,
// `cc`, `reply_to`, `headers`, `tags`, and an `Idempotency-Key` header) and `GET /domains`, both needing
// a bearer key and a User-Agent. Errors come as Resend sends them: an HTTP status and a JSON body with
// `statusCode`, `name` and `message`. Each mail it accepts is read back into Mail's terms.

import type { Mail, VendorFailureKind } from '@devresponse/voice-contracts';

export interface FakeDomain {
  name: string;
  status: string;
}

export class FakeResend {
  readonly #key: string;
  readonly #access: 'full' | 'sending';
  readonly #domains: FakeDomain[];
  readonly #failures: VendorFailureKind[] = [];
  readonly #sent: Mail[] = [];
  readonly #keys = new Map<string, { payload: string; id: string }>();
  /** The raw bodies of accepted sends, oldest first (a test control). */
  readonly bodies: Array<Record<string, unknown>> = [];
  /** Every request with a good key, oldest first. */
  readonly requests: Array<{ method: string; path: string; idempotencyKey: string | null }> = [];
  /** Whether `GET /domains` says there are more domains than it lists. */
  hasMore = false;

  constructor(options: { key: string; domains: FakeDomain[]; access?: 'full' | 'sending' }) {
    this.#key = options.key;
    this.#domains = options.domains;
    this.#access = options.access ?? 'full';
  }

  /** Test control: the next request fails the way `kind` names, as Resend sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** Test control: the mail Resend accepted, oldest first. */
  get sent(): Mail[] {
    return this.#sent.map((mail) => ({ ...mail, to: [...mail.to] }));
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    if ((request.headers.get('user-agent') ?? '') === '') return new Response('error code: 1010', { status: 403 });
    const authorization = request.headers.get('authorization');
    if (authorization === null) return error(401, 'missing_api_key', 'Missing API key in the authorization header.');
    if (authorization !== `Bearer ${this.#key}`) return error(400, 'validation_error', 'API key is invalid');
    const path = new URL(request.url).pathname;
    const idempotencyKey = request.headers.get('idempotency-key');
    this.requests.push({ method: request.method, path, idempotencyKey });
    if (path === '/emails' && request.method === 'POST') return this.#send(await request.text(), idempotencyKey);
    if (this.#access === 'sending') {
      return error(401, 'restricted_api_key', 'This API key is restricted to only send emails');
    }
    if (path === '/domains' && request.method === 'GET') {
      return json(200, {
        object: 'list',
        has_more: this.hasMore,
        data: this.#domains.map((domain, index) => ({ id: `domain-${index}`, ...domain })),
      });
    }
    return error(404, 'not_found', 'The requested endpoint does not exist.');
  };

  #send(payload: string, idempotencyKey: string | null): Response {
    const body = JSON.parse(payload) as Record<string, unknown>;
    const from = String(body.from ?? '');
    const domain = (/<([^>]+)>/.exec(from)?.[1] ?? from).split('@')[1]?.toLowerCase();
    if (domain === undefined) return error(422, 'validation_error', 'Invalid `from` field.');
    if (!this.#domains.some((one) => one.name === domain && one.status === 'verified')) {
      return error(403, 'validation_error', `The ${domain} domain is not verified. Please, add and verify your domain`);
    }
    const to = Array.isArray(body.to) ? body.to.map(String) : [];
    if (to.length === 0 || to.length > 50) return error(422, 'validation_error', 'Invalid `to` field.');
    if (typeof body.subject !== 'string' || typeof body.text !== 'string') {
      return error(422, 'missing_required_field', 'Missing `subject` or `text` field.');
    }
    const tags = (Array.isArray(body.tags) ? body.tags : []) as Array<{ name?: unknown; value?: unknown }>;
    for (const tag of tags) {
      if (!/^[\w-]{1,256}$/.test(String(tag.name)) || !/^[\w-]{1,256}$/.test(String(tag.value))) {
        return error(
          422,
          'validation_error',
          'Tags should only contain ASCII letters, numbers, underscores, or dashes.',
        );
      }
    }
    if (idempotencyKey !== null) {
      if (idempotencyKey.length === 0 || idempotencyKey.length > 256) {
        return error(400, 'invalid_idempotency_key', 'The idempotency key must be between 1-256 characters.');
      }
      const earlier = this.#keys.get(idempotencyKey);
      if (earlier !== undefined) {
        return earlier.payload === payload
          ? json(200, { id: earlier.id })
          : error(409, 'invalid_idempotent_request', 'This idempotency key has been used with a different payload.');
      }
    }
    const headers = (body.headers ?? {}) as Record<string, string>;
    const inReplyTo = headers['In-Reply-To'];
    const references = headers.References;
    const tag = tags.find((one) => one.name === 'dr-tag')?.value;
    this.bodies.push(body);
    this.#sent.push({
      to,
      ...(Array.isArray(body.cc) ? { cc: body.cc.map(String) } : {}),
      from,
      subject: body.subject,
      text: body.text,
      ...(typeof body.html === 'string' ? { html: body.html } : {}),
      ...(typeof body.reply_to === 'string' ? { replyTo: body.reply_to } : {}),
      // A tag can't hold a dot: Voice's own tags are `<subject>.<event>`.
      ...(typeof tag === 'string' ? { tag: tag.replace('_', '.') } : {}),
      ...(inReplyTo === undefined ? {} : { inReplyTo }),
      ...(references === undefined ? {} : { references: references.split(' ') }),
    });
    const id = `49a3999c-0ce1-4ea6-ab68-${String(this.#sent.length).padStart(12, '0')}`;
    if (idempotencyKey !== null) this.#keys.set(idempotencyKey, { payload, id });
    return json(200, { id });
  }
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return error(503, 'service_unavailable', 'Service temporarily unavailable.');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      return error(429, 'daily_quota_exceeded', 'You have reached your daily email sending quota.');
    case 'rate_limited':
      return error(429, 'rate_limit_exceeded', 'Too many requests.');
    case 'auth':
      return error(401, 'validation_error', 'API key is invalid');
    case 'not_found':
      return error(404, 'not_found', 'The requested endpoint does not exist.');
    case 'invalid_request':
      return error(422, 'validation_error', 'Invalid `to` field.');
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(statusCode: number, name: string, message: string): Response {
  return json(statusCode, { statusCode, name, message });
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
