// An HTTP-level fake of Postmark's Email API for the mailer's tests, built from the API reference:
// `POST /email` (`From` a confirmed sender, `To` as a comma-separated list of at most 50, `Subject`,
// `TextBody`, `HtmlBody`, `ReplyTo`, `Tag`, `MessageStream`) and `GET /server`, both needing the
// `X-Postmark-Server-Token` header. Errors come as Postmark sends them: an HTTP status and a JSON
// body with an `ErrorCode` and a `Message`. Each mail it accepts is read back into Mail's terms.

import type { Mail, VendorFailureKind } from '@devresponse/voice-contracts';

export class FakePostmark {
  readonly #token: string;
  readonly #senders: string[];
  readonly #failures: VendorFailureKind[] = [];
  readonly #sent: Mail[] = [];
  /** The raw bodies of sends, oldest first (a test control). */
  readonly bodies: Array<Record<string, unknown>> = [];
  /** Every request it answered, oldest first: method and path. */
  readonly requests: Array<{ method: string; path: string }> = [];

  constructor(options: { token: string; senders: string[] }) {
    this.#token = options.token;
    this.#senders = options.senders;
  }

  /** Test control: the next request fails the way `kind` names, as Postmark sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** Test control: the mail Postmark accepted, oldest first. */
  get sent(): Mail[] {
    return this.#sent.map((mail) => ({ ...mail, to: [...mail.to] }));
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    if (request.headers.get('accept') !== 'application/json') return answer(415, 0, 'Accept must be application/json.');
    if (request.headers.get('x-postmark-server-token') !== this.#token) {
      return answer(401, 10, 'No Account or Server API tokens were supplied in the HTTP headers.');
    }
    const path = new URL(request.url).pathname;
    this.requests.push({ method: request.method, path });
    if (request.method === 'GET' && path === '/server') {
      return json(200, { ID: 1, Name: 'Voice', DeliveryType: 'Live', InboundAddress: '' });
    }
    if (request.method !== 'POST' || path !== '/email') return answer(404, 0, 'Not found.');
    const body = (await request.json()) as Record<string, unknown>;
    const from = String(body.From ?? '');
    const address = (/<([^>]+)>/.exec(from)?.[1] ?? from).toLowerCase();
    if (!this.#senders.includes(address)) {
      return answer(422, 400, "The 'From' address you supplied is not a Sender Signature on your account.");
    }
    const to =
      typeof body.To === 'string'
        ? body.To.split(',')
            .map((item) => item.trim())
            .filter((item) => item !== '')
        : [];
    if (to.length === 0 || to.length > 50) return answer(422, 300, 'Invalid email request: 1 to 50 recipients.');
    if (typeof body.Subject !== 'string' || typeof body.TextBody !== 'string') {
      return answer(422, 300, 'Invalid email request: Provide either email TextBody or HtmlBody or both.');
    }
    if (body.Tag !== undefined && (typeof body.Tag !== 'string' || body.Tag.length > 1000)) {
      return answer(422, 300, 'Invalid email request: Tag has at most 1000 characters.');
    }
    if (body.MessageStream !== 'outbound') return answer(422, 1235, 'The message stream does not exist.');
    this.bodies.push(body);
    const headers = (Array.isArray(body.Headers) ? body.Headers : []) as Array<{ Name?: unknown; Value?: unknown }>;
    const header = (name: string) => headers.find((one) => String(one.Name).toLowerCase() === name)?.Value;
    const messageId = header('message-id');
    const inReplyTo = header('in-reply-to');
    const references = header('references');
    const cc =
      typeof body.Cc === 'string'
        ? body.Cc.split(',')
            .map((item) => item.trim())
            .filter((item) => item !== '')
        : [];
    this.#sent.push({
      to,
      ...(cc.length > 0 ? { cc } : {}),
      from,
      subject: body.Subject,
      text: body.TextBody,
      ...(typeof body.HtmlBody === 'string' ? { html: body.HtmlBody } : {}),
      ...(typeof body.ReplyTo === 'string' ? { replyTo: body.ReplyTo } : {}),
      ...(typeof body.Tag === 'string' ? { tag: body.Tag } : {}),
      ...(typeof messageId === 'string' ? { messageId } : {}),
      ...(typeof inReplyTo === 'string' ? { inReplyTo } : {}),
      ...(typeof references === 'string' ? { references: references.split(' ') } : {}),
    });
    return json(200, {
      To: body.To,
      SubmittedAt: '2026-01-01T00:00:00.0000000Z',
      MessageID: `b7bc2f4a-e38e-4336-af7d-e6c3925${String(this.#sent.length).padStart(5, '0')}`,
      ErrorCode: 0,
      Message: 'OK',
    });
  };
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return answer(503, 100, 'Maintenance. The Postmark API is offline for maintenance.');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      return answer(422, 405, 'Not allowed to send. You have run out of credits.');
    case 'rate_limited':
      return answer(429, 0, 'Rate limit exceeded.');
    case 'auth':
      return answer(401, 10, 'Bad or missing API token.');
    case 'not_found':
      return answer(404, 0, 'Not found.');
    case 'invalid_request':
      return answer(422, 300, 'Invalid email request.');
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function answer(status: number, errorCode: number, message: string): Response {
  return json(status, { ErrorCode: errorCode, Message: message });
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
