// The recording format: one JSON object per line in `traffic.jsonl`, in the order things happened.
// Everything is redacted before it is written (redact.ts). `readFixture` and `toRawRequest` give the
// records back in the shapes the contracts use, so a fake or an adapter test can replay them.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RawRequest } from '@devresponse/voice-contracts';
import { z } from 'zod';
import type { Redactor } from './redact.ts';

const Base = { seq: z.number().int().positive(), at: z.string(), ms: z.number().nonnegative() };
const Headers = z.record(z.string(), z.string());
const HttpRequest = z.strictObject({
  method: z.string(),
  url: z.string(),
  headers: Headers,
  body: z.string().nullable(),
});
const HttpResponse = z.strictObject({ status: z.number().int(), headers: Headers, body: z.string().nullable() });
const Vendor = z.enum(['openai', 'twilio']);

export const FixtureRecordSchema = z.discriminatedUnion('kind', [
  /** A webhook the vendor sent us, and what we answered. `verified`: whether its signature checked out. */
  z.strictObject({
    ...Base,
    kind: z.literal('webhook'),
    vendor: Vendor,
    verified: z.boolean().nullable(),
    request: HttpRequest,
    response: HttpResponse,
  }),
  /** A request a script sent the vendor, and the answer. `response` is null when none arrived. */
  z.strictObject({
    ...Base,
    kind: z.literal('rest'),
    vendor: Vendor,
    request: HttpRequest,
    response: HttpResponse.nullable(),
    error: z.string().optional(),
  }),
  /** One sideband message. `direction`: `in` from the vendor, `out` from us. `channel` names the attachment. */
  z.strictObject({
    ...Base,
    kind: z.literal('sideband'),
    vendor: Vendor,
    session: z.string(),
    channel: z.string(),
    direction: z.enum(['in', 'out']),
    message: z.unknown(),
  }),
  /** The sideband opened, closed or failed. */
  z.strictObject({
    ...Base,
    kind: z.literal('channel'),
    vendor: Vendor,
    session: z.string(),
    channel: z.string(),
    event: z.enum(['open', 'close', 'error']),
    detail: z.string().optional(),
  }),
  /** Something the operator or the script noted, such as "the callee said hello". */
  z.strictObject({ ...Base, kind: z.literal('note'), text: z.string() }),
]);
export type FixtureRecord = z.infer<typeof FixtureRecordSchema>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type FixtureInput = DistributiveOmit<FixtureRecord, 'seq' | 'at' | 'ms'>;

export const TRAFFIC_FILE = 'traffic.jsonl';

// Response headers are recorded from an allowlist: a vendor's other headers name the account (an
// organization, a region, a cookie) and no fake needs them.
const RESPONSE_HEADERS = new Set(['content-type', 'content-length', 'date', 'retry-after']);
const RESPONSE_HEADER_PREFIXES = ['x-ratelimit', 'twilio-', 'x-twilio', 'openai-processing', 'x-request-id'];

function recordedResponseHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase();
      return RESPONSE_HEADERS.has(lower) || RESPONSE_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
    }),
  );
}

export class FixtureWriter {
  readonly dir: string;
  readonly #redactor: Redactor;
  readonly #now: () => number;
  readonly #started: number;
  #seq = 0;

  constructor(dir: string, redactor: Redactor, now: () => number = () => performance.timeOrigin + performance.now()) {
    this.dir = dir;
    this.#redactor = redactor;
    this.#now = now;
    this.#started = now();
    mkdirSync(dir, { recursive: true });
  }

  /** Milliseconds since the run began, for the scripts' own timing. */
  elapsed(): number {
    return this.#now() - this.#started;
  }

  write(input: FixtureInput): FixtureRecord {
    const now = this.#now();
    const record = FixtureRecordSchema.parse({
      ...this.#redact(input),
      seq: this.#seq + 1,
      at: new Date(now).toISOString(),
      ms: Math.round((now - this.#started) * 1000) / 1000,
    });
    // Counted only once the record is good, so a refused record leaves no gap in the numbering.
    this.#seq = record.seq;
    appendFileSync(join(this.dir, TRAFFIC_FILE), `${JSON.stringify(record)}\n`);
    return record;
  }

  note(text: string): void {
    this.write({ kind: 'note', text });
  }

  #redact(input: FixtureInput): FixtureInput {
    const r = this.#redactor;
    // Callers pass headers as they have them: a handler's answer may say `Content-Type`.
    const type = (headers: Record<string, string>) =>
      Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
    const request = (q: z.infer<typeof HttpRequest>) => ({
      method: q.method,
      // The query is redacted parameter by parameter, after decoding, as a form body is.
      url: r.url(q.url),
      headers: r.headers(q.headers),
      body: q.body === null ? null : r.body(q.body, type(q.headers)),
    });
    const response = (s: z.infer<typeof HttpResponse>) => ({
      status: s.status,
      headers: r.headers(recordedResponseHeaders(s.headers)),
      body: s.body === null ? null : r.body(s.body, type(s.headers)),
    });
    switch (input.kind) {
      case 'webhook':
        return { ...input, request: request(input.request), response: response(input.response) };
      case 'rest':
        return {
          ...input,
          request: request(input.request),
          response: input.response === null ? null : response(input.response),
          ...(input.error === undefined ? {} : { error: r.text(input.error) }),
        };
      case 'sideband':
        return { ...input, session: r.text(input.session), message: r.message(input.message) };
      case 'channel':
        return {
          ...input,
          session: r.text(input.session),
          ...(input.detail === undefined ? {} : { detail: r.text(input.detail) }),
        };
      case 'note':
        return { ...input, text: r.text(input.text) };
    }
  }
}

export function readFixture(file: string): FixtureRecord[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => FixtureRecordSchema.parse(JSON.parse(line)));
}

/** A recorded webhook as the contracts' adapters take one (`verifyWebhook(req, routeToken)`). */
export function toRawRequest(record: Extract<FixtureRecord, { kind: 'webhook' }>): RawRequest {
  return {
    method: record.request.method,
    url: record.request.url,
    headers: record.request.headers,
    body: new TextEncoder().encode(record.request.body ?? ''),
  };
}
