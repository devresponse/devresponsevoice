// The `local` DocumentExtractor (10.6; 7.7 "Text extraction") and GreetingConverter (7.7
// "Greetings"): clients of the parser role's private endpoints (app.ts). The integrator registers the
// extractor as the `document.extraction` adapter `local`, and the converter as the domain key
// `greetings`.
//
// What the parser answers comes from the container that opens hostile files (7.7 "Accepted risk"), so
// every answer is checked with ExtractionSchema; one that fails it is reported as a killed
// `internal_error`, which W1-KNOW counts like any kill (QUESTIONS.md Q11).
//
// Failures (contracts Q16; VendorError):
// - limits ParseLimitsSchema refuses: VendorError `invalid_request`, before anything is sent;
// - no parser URL, a refused connection or an unknown host: VendorError `unavailable`, before the
//   parser took the file; so is a 5xx such as the 503 of a draining parser;
// - no answer within the call's `timeoutMs` plus CLIENT_ANSWER_MARGIN_MS: VendorError `timeout`;
// - 400: `invalid_request`; 401 or 403: `auth`; 402, or a 429 naming a quota: `quota`; 429:
//   `rate_limited`; 404: `not_found`;
// - a connection that drops once the parser had the file (its container died at its memory limit):
//   not a VendorError, a killed `internal_error` (contracts Q16), so it never feeds the breaker.

import {
  type DocumentExtractor,
  type DocumentLang,
  type ExtractableType,
  type Extraction,
  ExtractionSchema,
  type FixtureFormat,
  FixtureFormatSchema,
  type GreetingConversion,
  GreetingConversionSchema,
  type GreetingConverter,
  type GreetingLimits,
  GreetingLimitsSchema,
  type GreetingType,
  isTargetFormat,
  type ParseLimits,
  ParseLimitsSchema,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { CHECK_TIMEOUT_MS, CLIENT_ANSWER_MARGIN_MS, OUTPUT_OVERHEAD_BYTES } from './limits.ts';
import { PARSE_REQUEST_HEADER, WireGreetingSchema } from './protocol.ts';

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface LocalClientOptions {
  /** The parser's private URL, such as `http://parser.railway.internal:8080`; null when not set. */
  url: string | null;
  /** Default: the global fetch. Tests pass their own. */
  fetch?: Fetch;
}

/** Codes of errors that mean the connection never reached the parser, on Node (undici) and Bun. */
const NOT_REACHED = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'FailedToOpenSocket',
  'UND_ERR_CONNECT_TIMEOUT',
  'ConnectionTimeout',
]);

export class ParserClient {
  readonly adapter: string;
  readonly #url: string | null;
  readonly #fetch: Fetch;

  constructor(adapter: string, options: LocalClientOptions) {
    this.adapter = adapter;
    this.#url = options.url === null ? null : trimSlashes(options.url);
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  error(kind: VendorFailureKind, message: string, extra: { status?: number; cause?: unknown } = {}): VendorError {
    return new VendorError({ kind, adapter: this.adapter, message, ...extra });
  }

  /**
   * Sends one request. Answers the response's JSON for a 200, `lost` when the connection dropped once
   * the parser had the file, and throws a VendorError for everything else. Answers are read through a
   * byte cap, since the parser is the container we assume can be taken over (7.7): a 200 past
   * `answerBytes`, or an error answer past ERROR_ANSWER_MAX_BYTES, is `lost` (a GET's is `unavailable`).
   */
  async send(
    path: string,
    init: { method: 'GET' | 'POST'; header?: unknown; body?: Uint8Array },
    waitMs: number,
    answerBytes: number = ERROR_ANSWER_MAX_BYTES,
  ) {
    if (this.#url === null) throw this.error('unavailable', 'the parser URL is not set (PARSER_URL)');
    const headers: Record<string, string> = {};
    if (init.header !== undefined) headers[PARSE_REQUEST_HEADER] = JSON.stringify(init.header);
    if (init.body !== undefined) headers['content-type'] = 'application/octet-stream';
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}${path}`, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: init.body as unknown as NonNullable<RequestInit['body']> }),
        signal: AbortSignal.timeout(waitMs),
      });
    } catch (error) {
      if (isTimeout(error))
        throw this.error('timeout', `the parser didn't answer within ${waitMs} ms`, { cause: error });
      if (init.body === undefined || NOT_REACHED.has(errorCode(error) ?? '')) {
        throw this.error('unavailable', "the parser can't be reached", { cause: error });
      }
      return { lost: true as const };
    }
    const ok = response.status === 200;
    let text: string | null;
    try {
      text = await readCapped(response, ok ? answerBytes : ERROR_ANSWER_MAX_BYTES);
    } catch (error) {
      if (isTimeout(error)) throw this.error('timeout', `the parser didn't answer within ${waitMs} ms`);
      text = null;
    }
    if (text === null) {
      if (init.body === undefined) throw this.error('unavailable', 'the parser sent an answer past its cap');
      return { lost: true as const };
    }
    if (ok) {
      try {
        return { lost: false as const, json: JSON.parse(text) as unknown };
      } catch {
        return { lost: true as const };
      }
    }
    throw this.error(kindOf(response.status, text), `the parser answered ${response.status}`, {
      status: response.status,
    });
  }

  async check(): Promise<void> {
    await this.send('/check', { method: 'GET' }, CHECK_TIMEOUT_MS);
  }
}

/** An error answer, or a check's, is a few words of JSON. */
export const ERROR_ANSWER_MAX_BYTES = 4096;
/** Room past the child's own output cap for the answer's JSON around it. */
const ANSWER_MARGIN_BYTES = 16_384;

/** The most an extraction answer may hold: the child's output cap for these limits, plus a margin. */
export function extractionAnswerBytes(limits: ParseLimits): number {
  return limits.maxChars * 6 + OUTPUT_OVERHEAD_BYTES + ANSWER_MARGIN_BYTES;
}

/** The most a greeting answer may hold: the longest clip at the target rate, 16-bit in base64, as the child's cap, plus a margin. */
export function greetingAnswerBytes(target: FixtureFormat, limits: GreetingLimits): number {
  return (
    Math.ceil((limits.maxDurationMs / 1000) * target.sampleRateHz * 2 * (4 / 3)) +
    OUTPUT_OVERHEAD_BYTES +
    ANSWER_MARGIN_BYTES
  );
}

/** The body as text, or null once it passes `cap` bytes; the rest is cancelled, never read. */
async function readCapped(response: Response, cap: number): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function kindOf(status: number, body: string): VendorFailureKind {
  if (status === 402 || (status === 429 && /quota/i.test(body))) return 'quota';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'unavailable';
  return 'invalid_request';
}

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

/** The system error code of a failed fetch: undici puts it on the cause, Bun on the error. */
function errorCode(error: unknown): string | null {
  for (let at: unknown = error, depth = 0; at !== null && typeof at === 'object' && depth < 4; depth += 1) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    at = (at as { cause?: unknown }).cause;
  }
  return null;
}

const LOST: Extraction = { ok: false, code: 'internal_error', retryable: true, killed: true };

export class LocalDocumentExtractor implements DocumentExtractor {
  readonly id = 'local' as const;
  readonly #client: ParserClient;

  constructor(options: LocalClientOptions) {
    this.#client = new ParserClient(this.id, options);
  }

  extract(file: { bytes: Uint8Array; type: ExtractableType; langs: DocumentLang[] }, limits: ParseLimits) {
    return this.#call('/extract', { type: file.type, langs: file.langs, limits }, file.bytes, limits);
  }

  ocr(file: { bytes: Uint8Array; pages: number[]; langs: DocumentLang[] }, limits: ParseLimits) {
    return this.#call('/ocr', { pages: file.pages, langs: file.langs, limits }, file.bytes, limits);
  }

  check(): Promise<void> {
    return this.#client.check();
  }

  async #call(
    path: string,
    header: { limits: ParseLimits } & Record<string, unknown>,
    bytes: Uint8Array,
    limits: ParseLimits,
  ): Promise<Extraction> {
    if (!ParseLimitsSchema.safeParse(limits).success) {
      throw this.#client.error('invalid_request', 'limits ParseLimitsSchema refuses');
    }
    const sent = await this.#client.send(
      path,
      { method: 'POST', header, body: bytes },
      limits.timeoutMs + CLIENT_ANSWER_MARGIN_MS,
      extractionAnswerBytes(limits),
    );
    if (sent.lost) return LOST;
    const parsed = ExtractionSchema.safeParse(sent.json);
    return parsed.success ? parsed.data : LOST;
  }
}

export function createLocalDocumentExtractor(options: LocalClientOptions): LocalDocumentExtractor {
  return new LocalDocumentExtractor(options);
}

const LOST_GREETING: GreetingConversion = { ok: false, code: 'internal_error', retryable: true, killed: true };

/**
 * The `local` GreetingConverter. As the extractor: limits or a target the schemas refuse throw
 * VendorError `invalid_request` before anything is sent; an answer that fails
 * GreetingConversionSchema, or a clip in another format than the target, is a killed `internal_error`
 * (QUESTIONS.md Q11), and so is a connection that drops once the parser had the greeting.
 */
export class LocalGreetingConverter implements GreetingConverter {
  readonly id = 'local' as const;
  readonly #client: ParserClient;

  constructor(options: LocalClientOptions) {
    this.#client = new ParserClient(this.id, options);
  }

  async convert(
    file: { bytes: Uint8Array; type: GreetingType },
    target: FixtureFormat,
    limits: GreetingLimits,
  ): Promise<GreetingConversion> {
    if (!GreetingLimitsSchema.safeParse(limits).success) {
      throw this.#client.error('invalid_request', 'limits GreetingLimitsSchema refuses');
    }
    if (!FixtureFormatSchema.safeParse(target).success) {
      throw this.#client.error('invalid_request', 'a target FixtureFormatSchema refuses');
    }
    const sent = await this.#client.send(
      '/greetings',
      { method: 'POST', header: { type: file.type, target, limits }, body: file.bytes },
      limits.timeoutMs + CLIENT_ANSWER_MARGIN_MS,
      greetingAnswerBytes(target, limits),
    );
    if (sent.lost) return LOST_GREETING;
    const answer = sent.json as { ok?: unknown };
    if (answer?.ok !== true) {
      const failure = GreetingConversionSchema.safeParse(answer);
      return failure.success && !failure.data.ok ? failure.data : LOST_GREETING;
    }
    const wire = WireGreetingSchema.safeParse(answer);
    if (!wire.success || !wire.data.ok) return LOST_GREETING;
    const clip = GreetingConversionSchema.safeParse({
      ...wire.data,
      audio: new Uint8Array(Buffer.from(wire.data.audio, 'base64')),
    });
    if (!clip.success || !clip.data.ok || !isTargetFormat(clip.data.format, target)) return LOST_GREETING;
    return clip.data;
  }

  check(): Promise<void> {
    return this.#client.check();
  }
}

export function createLocalGreetingConverter(options: LocalClientOptions): LocalGreetingConverter {
  return new LocalGreetingConverter(options);
}

/** The URL without trailing slashes; a loop, as a regular expression here can backtrack (CodeQL). */
function trimSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}
