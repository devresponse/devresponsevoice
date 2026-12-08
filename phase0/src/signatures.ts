// Webhook signatures, computed with node:crypto so the same code runs on Bun and Node 24.
// OpenAI follows the Standard Webhooks specification (its webhooks guide says so). Twilio signs the
// URL and the sorted form parameters with HMAC-SHA1 and the account's auth token by default, or with
// a shared key when the Webhooks configuration API sets one (design 19, row 16).

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function standardKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
}

export function standardWebhookSignature(secret: string, id: string, timestamp: string, body: string): string {
  return `v1,${createHmac('sha256', standardKey(secret)).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

export const STANDARD_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

/** Headers in lower case. False for a missing header, a time more than five minutes off, or no matching signature. */
export function verifyStandardWebhook(
  secret: string,
  headers: Readonly<Record<string, string>>,
  body: string,
  nowMs: number,
): boolean {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (id === undefined || timestamp === undefined || signatures === undefined || secret === '') return false;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs - seconds * 1000) > STANDARD_WEBHOOK_TOLERANCE_MS) return false;
  const expected = standardWebhookSignature(secret, id, timestamp, body);
  return signatures.split(' ').some((candidate) => equal(candidate, expected));
}

export type TwilioAlgorithm = 'sha1' | 'sha256';

/** The URL exactly as Twilio called it, then each form parameter's name and value, sorted by name. */
export function twilioSignature(
  key: string,
  url: string,
  params: Readonly<Record<string, string>>,
  algorithm: TwilioAlgorithm = 'sha1',
): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, name) => acc + name + params[name], url);
  return createHmac(algorithm, key).update(data).digest('base64');
}

/** A form-encoded or GET webhook. For a JSON body, pass no params and check `bodySHA256` with twilioBodyHashMatches. */
export function verifyTwilioSignature(
  key: string,
  url: string,
  params: Readonly<Record<string, string>>,
  signature: string | undefined,
  algorithm: TwilioAlgorithm = 'sha1',
): boolean {
  return signature !== undefined && key !== '' && equal(signature, twilioSignature(key, url, params, algorithm));
}

export function twilioBodyHashMatches(url: string, body: string): boolean {
  const claimed = new URL(url).searchParams.get('bodySHA256');
  return claimed !== null && equal(claimed, createHash('sha256').update(body).digest('hex'));
}

/** `key=<id>,algorithm=<name>` from X-Twilio-Webhooks-Signature-Settings; null when the auth token signed. */
export function twilioSignatureSettings(
  header: string | undefined,
): { key: string; algorithm: TwilioAlgorithm } | null {
  if (header === undefined) return null;
  // Names in any case, spaces around them, and a value may itself hold `=`.
  const parts: Record<string, string> = {};
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) parts[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
  }
  if (parts.key === undefined || parts.key === '') return null;
  return { key: parts.key, algorithm: /256/.test(parts.algorithm ?? '') ? 'sha256' : 'sha1' };
}
