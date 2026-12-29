// An HTTP-level fake of the Amazon SES v2 API for the mailer's tests, built from the API reference:
// `SendEmail` (`POST /v2/email/outbound-emails`, simple content with headers, at most 50 recipients, a
// sender that is a verified identity), `GetAccount` (`GET /v2/email/account`) and `GetEmailIdentity`
// (`GET /v2/email/identities/{identity}`). Errors come as SES sends them: the type in the
// `x-amzn-ErrorType` header and a JSON `message`. It checks AWS Signature V4 on every request with its
// own implementation (node:crypto), independent of the signer the mailer uses, against its own clock.
// Each mail it accepts is read back into Mail's terms, its tag from the `X-DR-Tag` header.

import { createHash, createHmac } from 'node:crypto';
import type { Mail, VendorFailureKind } from '@devresponse/voice-contracts';

export interface FakeSesOptions {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The verified identities: addresses or domains. */
  identities: string[];
  now: () => Date;
}

/** SigV4 allows a request's time to differ from the server's by 5 minutes at SES. */
const MAX_SKEW_MS = 5 * 60 * 1000;

export class FakeSes {
  readonly #options: FakeSesOptions;
  readonly #failures: VendorFailureKind[] = [];
  readonly #sent: Mail[] = [];
  /** The raw SendEmail bodies, oldest first (a test control). */
  readonly bodies: Array<Record<string, unknown>> = [];
  /** What GetAccount answers (a test control). */
  account: Record<string, unknown> = {
    SendingEnabled: true,
    EnforcementStatus: 'HEALTHY',
    ProductionAccessEnabled: true,
    SendQuota: { Max24HourSend: 50_000, MaxSendRate: 14, SentLast24Hours: 0 },
  };
  /** Every request it answered, oldest first: method and path. */
  readonly requests: Array<{ method: string; path: string }> = [];

  constructor(options: FakeSesOptions) {
    this.#options = options;
  }

  /** Test control: the next request fails the way `kind` names, as SES sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** Test control: the mail SES accepted, oldest first. */
  get sent(): Mail[] {
    return this.#sent.map((mail) => ({ ...mail, to: [...mail.to] }));
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    const url = new URL(request.url);
    const body = new Uint8Array(await request.arrayBuffer());
    const refused = this.#verify(request, url, body);
    if (refused !== null) return refused;
    this.requests.push({ method: request.method, path: url.pathname });
    if (request.method === 'GET' && url.pathname === '/v2/email/account') return json(200, this.account);
    const identity = /^\/v2\/email\/identities\/([^/]+)$/.exec(url.pathname)?.[1];
    if (request.method === 'GET' && identity !== undefined) {
      const name = decodeURIComponent(identity).toLowerCase();
      if (!this.#options.identities.includes(name))
        return error(404, 'NotFoundException', `Email identity <${name}> does not exist.`);
      return json(200, {
        IdentityType: name.includes('@') ? 'EMAIL_ADDRESS' : 'DOMAIN',
        VerifiedForSendingStatus: true,
      });
    }
    if (request.method !== 'POST' || url.pathname !== '/v2/email/outbound-emails') {
      return error(404, 'NotFoundException', 'Unknown operation.');
    }
    return this.#sendEmail(JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>);
  };

  #sendEmail(body: Record<string, unknown>): Response {
    const from = String(body.FromEmailAddress ?? '');
    const address = (/<([^>]+)>/.exec(from)?.[1] ?? from).toLowerCase();
    const domain = address.split('@')[1] ?? '';
    if (!this.#options.identities.includes(address) && !this.#options.identities.includes(domain)) {
      return error(400, 'MessageRejected', 'Email address is not verified.');
    }
    const to = (body.Destination as { ToAddresses?: unknown } | undefined)?.ToAddresses;
    if (!Array.isArray(to) || to.length === 0 || to.length > 50 || !to.every((item) => typeof item === 'string')) {
      return error(400, 'BadRequestException', 'Destination must have 1 to 50 recipients.');
    }
    const simple = (body.Content as { Simple?: Record<string, unknown> } | undefined)?.Simple;
    const subject = (simple?.Subject as { Data?: unknown } | undefined)?.Data;
    const parts = simple?.Body as { Text?: { Data?: unknown }; Html?: { Data?: unknown } } | undefined;
    if (typeof subject !== 'string' || typeof parts?.Text?.Data !== 'string') {
      return error(400, 'BadRequestException', 'Subject and a text body are required.');
    }
    const headers = (simple?.Headers ?? []) as Array<{ Name?: unknown; Value?: unknown }>;
    const tags = (body.EmailTags ?? []) as Array<{ Name?: unknown; Value?: unknown }>;
    for (const tag of tags) {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(String(tag.Name)) || !/^[A-Za-z0-9_-]{1,256}$/.test(String(tag.Value))) {
        return error(400, 'BadRequestException', 'Tag names and values contain only ASCII letters, digits, _ and -.');
      }
    }
    const replyTo = body.ReplyToAddresses as unknown[] | undefined;
    const header = (name: string) => headers.find((one) => String(one.Name).toLowerCase() === name)?.Value;
    const tag = header('x-dr-tag');
    const inReplyTo = header('in-reply-to');
    const references = header('references');
    const cc = (body.Destination as { CcAddresses?: unknown } | undefined)?.CcAddresses;
    this.bodies.push(body);
    this.#sent.push({
      to: [...(to as string[])],
      ...(Array.isArray(cc) && cc.length > 0 ? { cc: cc.map(String) } : {}),
      from,
      subject,
      text: parts.Text.Data,
      ...(typeof parts.Html?.Data === 'string' ? { html: parts.Html.Data } : {}),
      ...(Array.isArray(replyTo) && typeof replyTo[0] === 'string' ? { replyTo: replyTo[0] } : {}),
      ...(typeof tag === 'string' ? { tag } : {}),
      ...(typeof inReplyTo === 'string' ? { inReplyTo } : {}),
      ...(typeof references === 'string' ? { references: references.split(' ') } : {}),
    });
    return json(200, { MessageId: `0100019a-fake-${this.#sent.length}` });
  }

  /** Checks the request's SigV4 signature and its time. Null when it passes. */
  #verify(request: Request, url: URL, body: Uint8Array): Response | null {
    const header = request.headers.get('authorization') ?? '';
    const match = /^AWS4-HMAC-SHA256 Credential=([^,]+), ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]+)$/.exec(header);
    if (match === null) return error(403, 'MissingAuthenticationTokenException', 'Missing Authentication Token');
    const [credential = '', signedHeaders = '', signature = ''] = match.slice(1);
    const datetime = request.headers.get('x-amz-date') ?? '';
    const [accessKeyId, day, region, service, terminator] = credential.split('/');
    if (accessKeyId !== this.#options.accessKeyId) {
      return error(403, 'UnrecognizedClientException', 'The security token included in the request is invalid.');
    }
    if (
      day !== datetime.slice(0, 8) ||
      region !== this.#options.region ||
      service !== 'ses' ||
      terminator !== 'aws4_request'
    ) {
      return error(403, 'InvalidSignatureException', 'Credential should be scoped correctly.');
    }
    const signedAt = parseAmzDate(datetime);
    if (signedAt === null || Math.abs(this.#options.now().getTime() - signedAt) > MAX_SKEW_MS) {
      return error(403, 'InvalidSignatureException', 'Signature expired.');
    }
    const names = signedHeaders.split(';');
    if (!names.includes('host')) return error(403, 'InvalidSignatureException', 'host must be signed.');
    const payloadHash = request.headers.get('x-amz-content-sha256') ?? sha256Hex(body);
    if (payloadHash !== sha256Hex(body)) return error(403, 'InvalidSignatureException', 'Payload hash mismatch.');
    const canonicalHeaders = names
      .map(
        (name) =>
          `${name}:${name === 'host' ? url.host : (request.headers.get(name) ?? '').trim().replace(/\s+/g, ' ')}\n`,
      )
      .join('');
    const canonicalQuery = [...url.searchParams]
      .map(([name, value]) => `${rfc3986(name)}=${rfc3986(value)}`)
      .sort()
      .join('&');
    const canonicalPath = url.pathname
      .split('/')
      .map((segment) => rfc3986(decodeURIComponent(segment)))
      .map((segment) => rfc3986(segment))
      .join('/');
    const canonicalRequest = [
      request.method,
      canonicalPath,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${day}/${region}/ses/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', datetime, scope, sha256Hex(canonicalRequest)].join('\n');
    let key = hmac(`AWS4${this.#options.secretAccessKey}`, day ?? '');
    key = hmac(key, region ?? '');
    key = hmac(key, 'ses');
    key = hmac(key, 'aws4_request');
    const expected = createHmac('sha256', key).update(stringToSign).digest('hex');
    return expected === signature
      ? null
      : error(
          403,
          'InvalidSignatureException',
          'The request signature we calculated does not match the signature you provided.',
        );
  }
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return error(503, 'ServiceUnavailable', 'Service unavailable.');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      return error(400, 'SendingPausedException', 'Sending is paused for this account.');
    case 'rate_limited':
      return error(429, 'TooManyRequestsException', 'Maximum sending rate exceeded.');
    case 'auth':
      return error(403, 'UnrecognizedClientException', 'The security token included in the request is invalid.');
    case 'not_found':
      return error(404, 'NotFoundException', 'Not found.');
    case 'invalid_request':
      return error(400, 'BadRequestException', 'Bad request.');
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function error(status: number, type: string, message: string): Response {
  return json(
    status,
    { message },
    { 'x-amzn-ErrorType': `${type}:http://internal.amazon.com/coral/com.amazonaws.sesv2/` },
  );
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** RFC 3986 percent-encoding, as SigV4 canonicalizes. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function parseAmzDate(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (match === null) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  return Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 0, h ?? 0, mi ?? 0, s ?? 0);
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
