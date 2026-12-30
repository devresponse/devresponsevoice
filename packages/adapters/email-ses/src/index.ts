// Amazon SES, a fallback mailer (7.1), as a Mailer (10.6), over the SES v2 API (`SendEmail`,
// `GetAccount`, `GetEmailIdentity`) signed with AWS Signature V4 (aws4fetch). W1-SUPA. It sends from
// the operator's account and has no `vendor`: no organization holds SES credentials.

import {
  type Mail,
  type Mailer,
  type MailReceipt,
  Secret,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { AwsV4Signer } from 'aws4fetch';
import { env } from './env.ts';
import { type Classify, type Fetch, field, requestJson, type Sign, withoutTrailingSlashes, wordsOf } from './http.ts';
import { SentKeys } from './sent-keys.ts';

export { env } from './env.ts';
export type { Fetch } from './http.ts';
export { SENT_KEY_LIMIT, SENT_KEY_TTL_MS } from './sent-keys.ts';

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const SES_MAILER_ID = 'ses';

/** The header that carries `Mail.tag` exactly; SES's own message tag gets a cleaned copy (QUESTIONS.md Q4). */
export const SES_TAG_HEADER = 'X-DR-Tag';
/** The name of the SES message tag that carries `Mail.tag`. */
export const SES_TAG_NAME = 'dr-tag';

/** SES takes at most 50 recipients a message (API reference, `Destination`). */
const MAX_RECIPIENTS = 50;
const DEFAULT_TIMEOUT_MS = 10_000;

export interface SesMailerSettings {
  /** `SES_REGION`. Default `ca-central-1`. */
  region?: string;
  /** `SES_ACCESS_KEY_ID`. */
  accessKeyId?: string | undefined;
  /** `SES_SECRET_ACCESS_KEY`. */
  secretAccessKey?: Secret | undefined;
  /** `SES_FROM`: the sender, a verified identity. */
  from?: string | undefined;
  /** `SES_CONFIGURATION_SET`. */
  configurationSet?: string | undefined;
  /** Default `https://email.{region}.amazonaws.com`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 10,000. */
  timeoutMs?: number;
  /** The clock the signatures and the remembered idempotency keys use. Default: the system's. */
  now?: () => Date;
}

/** The settings in the environment (src/env.ts). */
export function sesSettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): SesMailerSettings {
  const values = env.read(source);
  return {
    region: values.SES_REGION,
    accessKeyId: values.SES_ACCESS_KEY_ID,
    secretAccessKey: values.SES_SECRET_ACCESS_KEY === undefined ? undefined : new Secret(values.SES_SECRET_ACCESS_KEY),
    from: values.SES_FROM,
    configurationSet: values.SES_CONFIGURATION_SET,
  };
}

/**
 * Reads SES's error type (the `x-amzn-ErrorType` header, or the body's `__type` or `code`) and message:
 * a suspended account or paused sending is `quota`, and so is a spent daily quota whatever the type;
 * throttling and a sending rate over the limit are `rate_limited` (Q6, Q194; QUESTIONS.md Q5).
 */
const classify: Classify = ({ body, headers }) => {
  const type = errorType(body, headers);
  const words = wordsOf(body);
  if (type === 'AccountSuspendedException' || type === 'SendingPausedException') return 'quota';
  if (/daily (message )?quota|sending quota/.test(words)) return 'quota';
  if (type === 'TooManyRequestsException' || type === 'ThrottlingException' || type === 'Throttling')
    return 'rate_limited';
  if (/maximum sending rate/.test(words)) return 'rate_limited';
  if (
    type === 'UnrecognizedClientException' ||
    type === 'InvalidSignatureException' ||
    type === 'AccessDeniedException' ||
    type === 'SignatureDoesNotMatch'
  ) {
    return 'auth';
  }
  return null;
};

function errorType(body: unknown, headers: Headers): string {
  const raw = headers.get('x-amzn-errortype') ?? field(body, '__type') ?? field(body, 'code') ?? '';
  const text = typeof raw === 'string' ? raw : '';
  // `AccountSuspendedException:http://internal.amazon.com/...` or `com.amazonaws...#Name`.
  return text.split(':')[0]?.split('#').at(-1) ?? '';
}

export class SesMailer implements Mailer {
  readonly id = SES_MAILER_ID;
  readonly #settings: SesMailerSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;
  readonly #now: () => Date;
  readonly #sent: SentKeys;

  constructor(settings: SesMailerSettings) {
    this.#settings = settings;
    const region = settings.region ?? 'ca-central-1';
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? `https://email.${region}.amazonaws.com`);
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
    this.#now = settings.now ?? (() => new Date());
    this.#sent = new SentKeys(this.#now);
  }

  /**
   * Sends one message to every address in `to` and `cc`, from `mail.from` or else SES_FROM. SES has no
   * idempotency keys: a repeated key is sent at most once per process (src/sent-keys.ts; QUESTIONS.md
   * Q3), and answers no receipt. SES writes the Message-ID itself (`<MessageId@...amazonses.com>`), so
   * `mail.messageId` is not sent; In-Reply-To and References are, as headers.
   */
  async send(mail: Mail): Promise<MailReceipt | undefined> {
    const sign = this.#signer();
    const from = mail.from ?? this.#settings.from;
    if (from === undefined) throw this.#error('auth', 'SES_FROM is not set');
    const cc = mail.cc ?? [];
    if (mail.to.length === 0 || mail.to.length + cc.length > MAX_RECIPIENTS) {
      throw this.#error('invalid_request', `a mail needs 1 to ${MAX_RECIPIENTS} recipients`);
    }
    const tag = mail.tag === undefined ? undefined : headerValue(mail.tag);
    const headers = [
      ...(tag === undefined ? [] : [{ Name: SES_TAG_HEADER, Value: tag }]),
      ...(mail.inReplyTo === undefined ? [] : [{ Name: 'In-Reply-To', Value: headerValue(mail.inReplyTo) }]),
      ...(mail.references === undefined || mail.references.length === 0
        ? []
        : [{ Name: 'References', Value: referencesValue(mail.references) }]),
    ];
    const body = {
      FromEmailAddress: from,
      Destination: { ToAddresses: [...mail.to], ...(cc.length === 0 ? {} : { CcAddresses: [...cc] }) },
      ...(mail.replyTo === undefined ? {} : { ReplyToAddresses: [mail.replyTo] }),
      Content: {
        Simple: {
          Subject: { Data: mail.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: mail.text, Charset: 'UTF-8' },
            ...(mail.html === undefined ? {} : { Html: { Data: mail.html, Charset: 'UTF-8' } }),
          },
          ...(headers.length === 0 ? {} : { Headers: headers }),
        },
      },
      ...(tag === undefined ? {} : { EmailTags: [{ Name: SES_TAG_NAME, Value: tagValue(tag) }] }),
      ...(this.#settings.configurationSet === undefined
        ? {}
        : { ConfigurationSetName: this.#settings.configurationSet }),
    };
    let receipt: MailReceipt | undefined;
    await this.#sent.once(mail.idempotencyKey, async () => {
      const answer = await this.#request('POST', '/v2/email/outbound-emails', sign, body);
      const id = field(answer, 'MessageId');
      if (typeof id !== 'string') throw this.#error('unavailable', 'the answer held no MessageId');
      receipt = { providerMessageId: id };
    });
    return receipt;
  }

  /**
   * Reads the account and the sender's identity, which sends nothing (13.4; Q13): a paused or shut
   * down account, or one whose daily quota is spent, is `quota`; a sender that isn't a verified
   * identity is `auth`, naming SES_FROM (QUESTIONS.md Q6).
   */
  async check(): Promise<void> {
    const sign = this.#signer();
    const from = this.#settings.from;
    if (from === undefined) throw this.#error('auth', 'SES_FROM is not set');
    const account = await this.#request('GET', '/v2/email/account', sign);
    if (field(account, 'SendingEnabled') === false || field(account, 'EnforcementStatus') === 'SHUTDOWN') {
      throw this.#error('quota', 'sending is paused or shut down for the account');
    }
    const quota = field(account, 'SendQuota');
    const max = field(quota, 'Max24HourSend');
    const sent = field(quota, 'SentLast24Hours');
    if (typeof max === 'number' && typeof sent === 'number' && max >= 0 && sent >= max) {
      throw this.#error('quota', 'the account sent its 24-hour quota');
    }
    const address = addressOf(from);
    const domain = address.split('@')[1] ?? '';
    for (const identity of [domain, address]) {
      if (identity === '') continue;
      try {
        const found = await this.#request('GET', `/v2/email/identities/${encodeURIComponent(identity)}`, sign);
        if (field(found, 'VerifiedForSendingStatus') === true) return;
      } catch (error) {
        if (!(error instanceof VendorError) || error.kind !== 'not_found') throw error;
      }
    }
    throw this.#error('auth', 'SES_FROM is not a verified identity, by its address or its domain');
  }

  /** Signs with the settings' keys; fails as `auth`, naming the missing settings. */
  #signer(): Sign {
    const { accessKeyId, secretAccessKey } = this.#settings;
    const missing = [
      ...(accessKeyId === undefined ? ['SES_ACCESS_KEY_ID'] : []),
      ...(secretAccessKey === undefined ? ['SES_SECRET_ACCESS_KEY'] : []),
    ];
    if (accessKeyId === undefined || secretAccessKey === undefined) {
      throw this.#error('auth', `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set`);
    }
    const region = this.#settings.region ?? 'ca-central-1';
    return async ({ method, url, headers, body }) => {
      const signer = new AwsV4Signer({
        method,
        url,
        headers,
        ...(body === undefined ? {} : { body }),
        accessKeyId,
        secretAccessKey: secretAccessKey.reveal(),
        service: 'ses',
        region,
        datetime: amzDate(this.#now()),
      });
      const signed = await signer.sign();
      return Object.fromEntries(signed.headers.entries());
    };
  }

  #request(method: 'GET' | 'POST', path: string, sign: Sign, body?: unknown): Promise<unknown> {
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method,
      url: `${this.#baseUrl}${path}`,
      headers: {},
      body,
      classify,
      sign,
    });
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message: `${this.id}: ${message}` });
  }
}

/** `alerts@example.com` from `DevResponse <alerts@example.com>` or the bare address. */
function addressOf(from: string): string {
  const open = from.lastIndexOf('<');
  const close = from.lastIndexOf('>');
  return (open >= 0 && close > open ? from.slice(open + 1, close) : from).trim().toLowerCase();
}

/** A header value on one line. */
function headerValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').slice(0, 256);
}

/** References on one line: the Message-IDs, the first and the newest kept when they do not all fit in 998 characters. */
function referencesValue(ids: readonly string[]): string {
  const clean = ids.map((id) => id.replace(/[\r\n\s]+/g, '')).filter((id) => id !== '');
  while (clean.length > 1 && clean.join(' ').length > 998) clean.splice(1, 1);
  return clean.join(' ');
}

/** An SES message tag value: ASCII letters, digits, `_` and `-`, at most 256 (API reference, `MessageTag`). */
function tagValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256) || '_';
}

/** The `X-Amz-Date` form, `20260101T000000Z`. */
function amzDate(at: Date): string {
  return at.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/**
 * The SES mailer, registered as `ses` (`AdapterFactory`, packages/jobs). One instance serves every
 * binding: it ignores bindings, and keeps the process's sent idempotency keys.
 */
export function createSesMailer(settings: SesMailerSettings = sesSettingsFromEnv()): Mailer {
  return new SesMailer(settings);
}
