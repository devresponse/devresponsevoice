// Postmark, the second fallback mailer (7.1), as a Mailer (10.6), over Postmark's Email API (`POST /email`,
// `GET /server`). W1-SUPA. It sends from the operator's server and has no `vendor`: no organization
// holds Postmark credentials.

import {
  type Mail,
  type Mailer,
  type MailReceipt,
  Secret,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { env } from './env.ts';
import { type Classify, type Fetch, field, requestJson, withoutTrailingSlashes } from './http.ts';
import { SentKeys } from './sent-keys.ts';

export { env } from './env.ts';
export type { Fetch } from './http.ts';
export { SENT_KEY_LIMIT, SENT_KEY_TTL_MS } from './sent-keys.ts';

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const POSTMARK_MAILER_ID = 'postmark';

/** Postmark takes at most 50 recipients a message, and a tag of at most 1,000 characters (API reference, "Email"). */
const MAX_RECIPIENTS = 50;
const MAX_TAG = 1000;
const DEFAULT_TIMEOUT_MS = 10_000;

/** API error codes (API reference, "API error codes") and the failure each one is (QUESTIONS.md Q5). */
const ERROR_CODES: ReadonlyMap<number, VendorFailureKind> = new Map([
  // No valid token, or sending refused from this IP address.
  [10, 'auth'],
  [1480, 'auth'],
  // The account can't send: out of credits, pending approval, not approved.
  [405, 'quota'],
  [412, 'quota'],
  [413, 'quota'],
  // Postmark's API is down for maintenance.
  [100, 'unavailable'],
]);

export interface PostmarkMailerSettings {
  /** `POSTMARK_SERVER_TOKEN`. */
  serverToken?: Secret | undefined;
  /** `POSTMARK_FROM`. */
  from?: string | undefined;
  /** `POSTMARK_MESSAGE_STREAM`. Default `outbound`. */
  messageStream?: string;
  /** Default `https://api.postmarkapp.com`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 10,000. */
  timeoutMs?: number;
  /** The clock the remembered idempotency keys use. Default: the system's. */
  now?: () => Date;
}

/** The settings in the environment (src/env.ts). */
export function postmarkSettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): PostmarkMailerSettings {
  const values = env.read(source);
  return {
    serverToken: values.POSTMARK_SERVER_TOKEN === undefined ? undefined : new Secret(values.POSTMARK_SERVER_TOKEN),
    from: values.POSTMARK_FROM,
    messageStream: values.POSTMARK_MESSAGE_STREAM,
  };
}

/** Reads Postmark's `ErrorCode`: the code decides, whatever the status (Q6, Q194; QUESTIONS.md Q5). */
const classify: Classify = ({ body }) => {
  const code = field(body, 'ErrorCode');
  return typeof code === 'number' ? (ERROR_CODES.get(code) ?? null) : null;
};

export class PostmarkMailer implements Mailer {
  readonly id = POSTMARK_MAILER_ID;
  readonly #settings: PostmarkMailerSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;
  readonly #sent: SentKeys;

  constructor(settings: PostmarkMailerSettings) {
    this.#settings = settings;
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? 'https://api.postmarkapp.com');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
    this.#sent = new SentKeys(settings.now);
  }

  /**
   * Sends one message to every address in `to` and `cc`, from `mail.from` or else POSTMARK_FROM, with
   * the Message-ID, In-Reply-To and References headers it was given. Postmark has no idempotency keys:
   * a repeated key is sent at most once per process (src/sent-keys.ts; QUESTIONS.md Q3), and answers
   * no receipt.
   */
  async send(mail: Mail): Promise<MailReceipt | undefined> {
    const token = this.#token();
    const from = mail.from ?? this.#settings.from;
    if (from === undefined) throw this.#error('auth', 'POSTMARK_FROM is not set');
    const cc = mail.cc ?? [];
    if (mail.to.length === 0 || mail.to.length + cc.length > MAX_RECIPIENTS) {
      throw this.#error('invalid_request', `a mail needs 1 to ${MAX_RECIPIENTS} recipients`);
    }
    if (mail.tag !== undefined && mail.tag.length > MAX_TAG) {
      throw this.#error('invalid_request', `a tag has at most ${MAX_TAG} characters`);
    }
    const headers = [
      ...(mail.messageId === undefined ? [] : [{ Name: 'Message-ID', Value: oneLine(mail.messageId) }]),
      ...(mail.inReplyTo === undefined ? [] : [{ Name: 'In-Reply-To', Value: oneLine(mail.inReplyTo) }]),
      ...(mail.references === undefined || mail.references.length === 0
        ? []
        : [{ Name: 'References', Value: mail.references.map(oneLine).join(' ') }]),
    ];
    const body = {
      From: from,
      To: mail.to.join(', '),
      ...(cc.length === 0 ? {} : { Cc: cc.join(', ') }),
      Subject: mail.subject,
      TextBody: mail.text,
      ...(mail.html === undefined ? {} : { HtmlBody: mail.html }),
      ...(mail.replyTo === undefined ? {} : { ReplyTo: mail.replyTo }),
      ...(mail.tag === undefined ? {} : { Tag: mail.tag }),
      ...(headers.length === 0 ? {} : { Headers: headers }),
      MessageStream: this.#settings.messageStream ?? 'outbound',
    };
    let receipt: MailReceipt | undefined;
    await this.#sent.once(mail.idempotencyKey, async () => {
      const answer = await this.#request('POST', '/email', token, body);
      const code = field(answer, 'ErrorCode');
      if (code !== 0 && code !== undefined) {
        throw this.#error(
          ERROR_CODES.get(Number(code)) ?? 'invalid_request',
          `the send answered ErrorCode ${Number(code)}`,
        );
      }
      const id = field(answer, 'MessageID');
      if (typeof id !== 'string') throw this.#error('unavailable', 'the answer held no MessageID');
      receipt = { providerMessageId: id };
    });
    return receipt;
  }

  /** Reads the server, which sends nothing (13.4; Q13): it checks the token. */
  async check(): Promise<void> {
    const token = this.#token();
    if (this.#settings.from === undefined) throw this.#error('auth', 'POSTMARK_FROM is not set');
    await this.#request('GET', '/server', token);
  }

  #token(): Secret {
    const token = this.#settings.serverToken;
    if (token === undefined) throw this.#error('auth', 'POSTMARK_SERVER_TOKEN is not set');
    return token;
  }

  #request(method: 'GET' | 'POST', path: string, token: Secret, body?: unknown): Promise<unknown> {
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method,
      url: `${this.#baseUrl}${path}`,
      headers: { 'x-postmark-server-token': token.reveal() },
      body,
      classify,
    });
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message: `${this.id}: ${message}` });
  }
}

/**
 * The Postmark mailer, registered as `postmark` (`AdapterFactory`, packages/jobs). One instance serves
 * every binding: it ignores bindings, and keeps the process's sent idempotency keys.
 */
export function createPostmarkMailer(settings: PostmarkMailerSettings = postmarkSettingsFromEnv()): Mailer {
  return new PostmarkMailer(settings);
}

/** A header value on one line, without spaces inside a Message-ID. */
function oneLine(value: string): string {
  return value.replace(/[\r\n\s]+/g, '');
}
