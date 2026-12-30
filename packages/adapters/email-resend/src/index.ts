// Resend, the live mailer (7.1), as a Mailer (10.6), over Resend's Email API (`POST /emails`,
// `GET /domains`). W1-SUPA. It sends from the operator's account and has no `vendor`: no organization
// holds Resend credentials.

import { createHash } from 'node:crypto';
import {
  type Mail,
  type Mailer,
  type MailReceipt,
  Secret,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { env } from './env.ts';
import { type Classify, type ErrorAnswer, type Fetch, field, requestJson, withoutTrailingSlashes } from './http.ts';

export { env } from './env.ts';
export type { Fetch } from './http.ts';

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const RESEND_MAILER_ID = 'resend';

/** Resend takes at most 50 recipients in `to` (API reference, "Send Email"); copies count here too. */
const MAX_RECIPIENTS = 50;
/** An idempotency key has 1 to 256 characters (docs, "Idempotency Keys"). */
const MAX_IDEMPOTENCY_KEY = 256;
const DEFAULT_TIMEOUT_MS = 10_000;
/** Resend refuses a request without a User-Agent (403, error code 1010). */
const USER_AGENT = 'devresponse-voice/1';
/** The name of the tag that carries `Mail.tag`. */
const TAG_NAME = 'dr-tag';
/** Resend's shared test domain: never in the account's list, and mail from it reaches only the account's owner. */
const TEST_DOMAIN = 'resend.dev';

/** Error names (API reference, "Errors") and the failure each one is (QUESTIONS.md Q5). */
const ERROR_NAMES: ReadonlyMap<string, VendorFailureKind> = new Map([
  ['missing_api_key', 'auth'],
  ['invalid_api_key', 'auth'],
  ['restricted_api_key', 'auth'],
  // The account can't send: its key is suspended, or its daily or monthly quota is used up.
  ['suspended_api_key', 'quota'],
  ['daily_quota_exceeded', 'quota'],
  ['monthly_quota_exceeded', 'quota'],
  ['rate_limit_exceeded', 'rate_limited'],
  // The same key or email is being worked on right now: the job tries again later.
  ['concurrent_idempotent_requests', 'rate_limited'],
  ['resource_locked', 'rate_limited'],
]);

/** The states of a domain that can't send yet, or any more (docs, "Managing Domains"). */
const DOMAIN_NOT_READY: ReadonlySet<unknown> = new Set(['not_started', 'pending', 'failed']);

export interface ResendMailerSettings {
  /** `RESEND_API_KEY`. */
  apiKey?: Secret | undefined;
  /** `RESEND_FROM`. */
  from?: string | undefined;
  /** Default `https://api.resend.com`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 10,000. */
  timeoutMs?: number;
}

/** The settings in the environment (src/env.ts). */
export function resendSettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): ResendMailerSettings {
  const values = env.read(source);
  return {
    apiKey: values.RESEND_API_KEY === undefined ? undefined : new Secret(values.RESEND_API_KEY),
    from: values.RESEND_FROM,
  };
}

export class ResendMailer implements Mailer {
  readonly id = RESEND_MAILER_ID;
  readonly #settings: ResendMailerSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;

  constructor(settings: ResendMailerSettings) {
    this.#settings = settings;
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? 'https://api.resend.com');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  /**
   * Sends one message to every address in `to` and `cc`, from `mail.from` or else RESEND_FROM, with the
   * In-Reply-To and References headers it was given. Resend writes the Message-ID itself, so
   * `messageId` is not sent (QUESTIONS.md Q4). A repeated `idempotencyKey` is sent at most once in 24
   * hours, by Resend (QUESTIONS.md Q3).
   */
  async send(mail: Mail): Promise<MailReceipt | undefined> {
    const key = this.#key();
    const from = mail.from ?? this.#settings.from;
    if (from === undefined) throw this.#error('auth', 'RESEND_FROM is not set');
    const cc = mail.cc ?? [];
    if (mail.to.length === 0 || mail.to.length + cc.length > MAX_RECIPIENTS) {
      throw this.#error('invalid_request', `a mail needs 1 to ${MAX_RECIPIENTS} recipients`);
    }
    const headers = {
      ...(mail.inReplyTo === undefined ? {} : { 'In-Reply-To': oneLine(mail.inReplyTo) }),
      ...(mail.references === undefined || mail.references.length === 0
        ? {}
        : { References: mail.references.map(oneLine).join(' ') }),
    };
    const body = {
      from,
      to: [...mail.to],
      ...(cc.length === 0 ? {} : { cc: [...cc] }),
      subject: mail.subject,
      text: mail.text,
      ...(mail.html === undefined ? {} : { html: mail.html }),
      ...(mail.replyTo === undefined ? {} : { reply_to: mail.replyTo }),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(mail.tag === undefined ? {} : { tags: [{ name: TAG_NAME, value: tagValue(mail.tag) }] }),
    };
    // The key was used for a mail that differs from this one: that mail is out, so this one isn't sent.
    let alreadySent = false;
    const answer = await this.#request(
      'POST',
      '/emails',
      key,
      (error) => {
        const name = field(error.body, 'name');
        if (name === 'invalid_idempotent_request') alreadySent = true;
        // An organization's own sender that Resend refuses is that mail's fault, not the account's.
        if (mail.from !== undefined && error.status === 403 && name === 'validation_error' && !aboutKey(error)) {
          return 'invalid_request';
        }
        return classify(error);
      },
      { body, idempotencyKey: mail.idempotencyKey },
    ).catch((error: unknown) => {
      if (alreadySent) return null;
      throw error;
    });
    if (answer === null) return undefined;
    const id = field(answer, 'id');
    if (typeof id !== 'string' || id === '') throw this.#error('unavailable', 'the answer held no id');
    return { providerMessageId: id };
  }

  /**
   * Reads the account's domains, which sends nothing (13.4; Q13): it checks the key, and that the
   * sender's domain is verified. A key with "Sending access" may read nothing, and Resend says so by
   * name, which proves the key is known, so the check passes (QUESTIONS.md Q6).
   */
  async check(): Promise<void> {
    const key = this.#key();
    const from = this.#settings.from;
    if (from === undefined) throw this.#error('auth', 'RESEND_FROM is not set');
    let sendingOnly = false;
    const answer = await this.#request('GET', '/domains?limit=100', key, (error) => {
      sendingOnly = field(error.body, 'name') === 'restricted_api_key';
      return classify(error);
    }).catch((error: unknown) => {
      if (sendingOnly) return null;
      throw error;
    });
    if (answer === null) return;
    const wanted = domainOf(from);
    if (wanted === TEST_DOMAIN) return;
    const listed = field(answer, 'data');
    const domains = Array.isArray(listed) ? listed : [];
    const domain = domains.find((one) => String(field(one, 'name')).toLowerCase() === wanted);
    if (domain === undefined) {
      if (field(answer, 'has_more') === true) return;
      throw this.#error('auth', "the domain of RESEND_FROM is not in the account's domains");
    }
    if (DOMAIN_NOT_READY.has(field(domain, 'status'))) {
      throw this.#error('auth', 'the domain of RESEND_FROM is not verified');
    }
  }

  #key(): Secret {
    const key = this.#settings.apiKey;
    if (key === undefined) throw this.#error('auth', 'RESEND_API_KEY is not set');
    return key;
  }

  #request(
    method: 'GET' | 'POST',
    path: string,
    key: Secret,
    read: Classify,
    send: { body?: unknown; idempotencyKey?: string | undefined } = {},
  ): Promise<unknown> {
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method,
      url: `${this.#baseUrl}${path}`,
      headers: {
        authorization: `Bearer ${key.reveal()}`,
        'user-agent': USER_AGENT,
        ...(send.idempotencyKey === undefined ? {} : { 'idempotency-key': keyValue(send.idempotencyKey) }),
      },
      body: send.body,
      classify: read,
      note: errorName,
    });
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message: `${this.id}: ${message}` });
  }
}

/** The Resend mailer, registered as `resend` (`AdapterFactory`, packages/jobs). It ignores bindings. */
export function createResendMailer(settings: ResendMailerSettings = resendSettingsFromEnv()): Mailer {
  return new ResendMailer(settings);
}

/** Reads Resend's error `name`: the name decides, whatever the status (Q6, Q194; QUESTIONS.md Q5). */
const classify: Classify = (error) => {
  const name = field(error.body, 'name');
  const kind = typeof name === 'string' ? ERROR_NAMES.get(name) : undefined;
  // A wrong key comes as a `validation_error`, with a status that isn't always 401.
  return kind ?? (name === 'validation_error' && aboutKey(error) ? 'auth' : null);
};

/** Whether a `validation_error` is about the API key, which only its message says. */
function aboutKey(error: ErrorAnswer): boolean {
  const message = field(error.body, 'message');
  return typeof message === 'string' && message.toLowerCase().includes('api key');
}

/** Resend's error name, such as `validation_error`: a word from its own list, never its message. */
function errorName(error: ErrorAnswer): string | null {
  const name = field(error.body, 'name');
  return typeof name === 'string' && /^[a-z_]{1,64}$/.test(name) ? name : null;
}

/** A key as Resend takes it: printable ASCII of at most 256 characters, else its SHA-256. */
function keyValue(key: string): string {
  if (key.length <= MAX_IDEMPOTENCY_KEY && /^[!-~]+$/.test(key)) return key;
  return createHash('sha256').update(key).digest('hex');
}

/** A tag value: ASCII letters, digits, `_` and `-`, at most 256 characters (API reference, "Send Email"). */
function tagValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256) || '_';
}

/** A Message-ID on one line, without spaces inside. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, '');
}

/** The domain of `Name <address>` or of a bare address. */
function domainOf(sender: string): string {
  const address = sender.slice(sender.lastIndexOf('<') + 1);
  const domain = address.slice(address.lastIndexOf('@') + 1).trim();
  return (domain.endsWith('>') ? domain.slice(0, -1) : domain).trim().toLowerCase();
}
