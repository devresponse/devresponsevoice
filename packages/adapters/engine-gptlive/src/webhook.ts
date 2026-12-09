// OpenAI's webhooks (10.1): `POST /hooks/openai/{routeToken}`. OpenAI signs them as the Standard
// Webhooks specification says (its webhooks guide): `webhook-id`, `webhook-timestamp` (whole seconds,
// the delivery attempt's time) and `webhook-signature` (`v1,<base64 HMAC-SHA256>` of
// `{id}.{timestamp}.{body}`, keyed with the `whsec_` secret's base64 bytes), one or more separated by
// spaces. node:crypto, so the same code runs on Bun and Node 24.
//
// An incoming call is `live.transport.incoming` (`live.call.incoming` is its deprecated name), with
// `data.session_id` and `data.sip_headers` as a list of `{ name, value }` (OpenAI's SIP guide). The
// SIP headers are the caller's metadata: untrusted, never authorization.

import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  type Credential,
  type E164,
  INBOUND_WEBHOOKS,
  type IncomingCall,
  type RawRequest,
  type VerifiedHook,
} from '@devresponse/voice-contracts';
import { field, GPT_LIVE_ID, parseJson, text } from './http.ts';

export const INCOMING_CALL_EVENT = 'live.transport.incoming';
/** The incoming-call event's deprecated name, which OpenAI may still send (SIP guide). */
export const INCOMING_CALL_EVENT_DEPRECATED = 'live.call.incoming';
/** The SIP header that marks an Out-B bridge (9.2 step 2). */
export const TASK_HEADER = 'x-dr-task';

/** The signing key: the secret without its `whsec_` prefix, base64-decoded (Standard Webhooks). */
function signingKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
}

/** `v1,<base64>`: the Standard Webhooks signature of one delivery. */
export function webhookSignature(secret: string, id: string, timestamp: string, body: Uint8Array): string {
  const mac = createHmac('sha256', signingKey(secret));
  mac.update(`${id}.${timestamp}.`);
  mac.update(body);
  return `v1,${mac.digest('base64')}`;
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface SignatureCheck {
  secret: string;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  nowMs: number;
}

/**
 * The time the vendor signed, when the signature is good and that time is within
 * INBOUND_WEBHOOKS.REPLAY_WINDOW_MS of now, before or after (12); otherwise null. An empty secret
 * never checks anything (Q2, Q73).
 */
export function checkSignature(check: SignatureCheck): { id: string; signedAt: Date } | null {
  const id = check.headers['webhook-id'];
  const timestamp = check.headers['webhook-timestamp'];
  const signatures = check.headers['webhook-signature'];
  if (check.secret === '' || id === undefined || id === '' || timestamp === undefined || signatures === undefined) {
    return null;
  }
  if (!/^[0-9]{1,12}$/.test(timestamp)) return null;
  const signedAtMs = Number(timestamp) * 1000;
  if (Math.abs(check.nowMs - signedAtMs) > INBOUND_WEBHOOKS.REPLAY_WINDOW_MS) return null;
  const expected = webhookSignature(check.secret, id, timestamp, check.body);
  const good = signatures
    .split(' ')
    .filter((candidate) => candidate !== '')
    .some((candidate) => sameText(candidate, expected));
  return good ? { id, signedAt: new Date(signedAtMs) } : null;
}

/** The query parameters of the URL the vendor called. */
export function queryOf(url: string): Record<string, string> {
  try {
    return Object.fromEntries(new URL(url).searchParams);
  } catch {
    return {};
  }
}

/**
 * A verified hook from a request whose signature checked out with this credential's secret. Exported
 * for the replay test, which reads recorded webhooks whose signatures redaction removed.
 */
export function verifiedHook(
  req: RawRequest,
  credential: Credential,
  checked: { id: string; signedAt: Date },
  receivedAt: Date,
): VerifiedHook | null {
  const payload = parseJson(new TextDecoder().decode(req.body));
  if (payload === null || typeof payload !== 'object') return null;
  return {
    adapter: GPT_LIVE_ID,
    kind: null,
    credential,
    eventId: checked.id,
    payload,
    query: queryOf(req.url),
    receivedAt,
    signedAt: checked.signedAt,
  };
}

/** The SIP headers, names in lower case; a repeated header keeps its first value. */
export function sipHeadersOf(data: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  const list = field(data, 'sip_headers');
  if (!Array.isArray(list)) return headers;
  for (const item of list) {
    const name = text(item, 'name');
    const value = text(item, 'value');
    if (name === undefined || value === undefined) continue;
    const key = name.trim().toLowerCase();
    if (key !== '' && !(key in headers)) headers[key] = value.trim();
  }
  return headers;
}

const E164_PATTERN = /^\+[1-9][0-9]{1,14}$/;

/**
 * The user part of a SIP address header (`"Name" <sip:+15145550142@host>;tag=…`, or a bare
 * `sip:` or `tel:` URI), decoded; null when there is none.
 */
export function sipUser(header: string | undefined): string | null {
  if (header === undefined) return null;
  // Found with indexOf, not a regex: the header is the caller's text (CodeQL's polynomial-regex rule).
  const open = header.indexOf('<');
  const close = open < 0 ? -1 : header.indexOf('>', open + 1);
  const uri = (open >= 0 && close > open ? header.slice(open + 1, close) : (header.split(';')[0] ?? '')).trim();
  const colon = uri.indexOf(':');
  if (colon < 0 || !['sip', 'sips', 'tel'].includes(uri.slice(0, colon).toLowerCase())) return null;
  let end = colon + 1;
  while (end < uri.length && !'@;?>'.includes(uri.charAt(end))) end += 1;
  const user = uri.slice(colon + 1, end);
  let decoded: string;
  try {
    decoded = decodeURIComponent(user);
  } catch {
    decoded = user;
  }
  return decoded.trim() === '' ? null : decoded.trim();
}

/** A number as E.164, or null when the text is not one: visual separators are dropped, nothing is guessed. */
export function asE164(value: string | null): E164 | null {
  if (value === null) return null;
  const compact = value.replace(/[\s().-]/g, '');
  return E164_PATTERN.test(compact) ? (compact as E164) : null;
}

/**
 * Reads an incoming call from a verified webhook's payload: null when it is about something else.
 * The caller is the From header's user part as received (E.164 when it is one, else the carrier's
 * text such as `anonymous`); the dialled number is the To header's when it is E.164, else null, and
 * always null on an Out-B bridge (`X-DR-Task`), whose To names the engine's SIP address (9.2 step 2).
 */
export function readIncoming(
  payload: unknown,
  credential: Credential,
  receivedAt: Date,
): Omit<IncomingCall, 'engine'> | null {
  const read = readIncomingOrReason(payload, credential, receivedAt);
  return 'call' in read ? read.call : null;
}

/** readIncoming, or why the webhook is not an incoming call: for the replay test and logs. */
export function readIncomingOrReason(
  payload: unknown,
  credential: Credential,
  receivedAt: Date,
): { call: Omit<IncomingCall, 'engine'> } | { ignored: string } {
  const type = text(payload, 'type');
  if (type !== INCOMING_CALL_EVENT && type !== INCOMING_CALL_EVENT_DEPRECATED) {
    return { ignored: `${type ?? 'a webhook without a type'} is not an incoming call` };
  }
  const data = field(payload, 'data');
  const sessionId = text(data, 'session_id');
  if (sessionId === undefined || sessionId === '') return { ignored: `${type} without data.session_id` };
  const sipHeaders = sipHeadersOf(data);
  const task = sipHeaders[TASK_HEADER];
  const taskId = task === undefined || task === '' ? null : task;
  const fromUser = sipUser(sipHeaders.from);
  return {
    call: {
      engineCallId: sessionId,
      from: asE164(fromUser) ?? fromUser ?? 'anonymous',
      to: taskId === null ? asE164(sipUser(sipHeaders.to)) : null,
      credential,
      sipHeaders,
      taskId,
      receivedAt,
    },
  };
}
