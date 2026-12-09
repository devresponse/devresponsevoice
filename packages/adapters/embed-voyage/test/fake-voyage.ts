// An HTTP-level fake of Voyage AI's API for the adapter's tests, built from the API reference:
// `POST /v1/embeddings` (at most 1,000 inputs and, for voyage-3.5, 320,000 tokens a request;
// `input_type` null, `query` or `document`; `output_dimension` of 256, 512, 1024 or 2048;
// `output_dtype`; `data[].index` names each input) and `GET /v1/files`, a read-only list. Errors are
// `{ "detail": ... }`. Vectors come from the contracts' FakeEmbedder (hashed words).

import type { VendorFailureKind } from '@devresponse/voice-contracts';
import { FakeEmbedder } from '@devresponse/voice-contracts/fakes';

const MODEL = 'voyage-3.5';
const MAX_INPUTS = 1000;
const MAX_TOKENS = 320_000;

export class FakeVoyage {
  readonly #key: string;
  readonly #failures: VendorFailureKind[] = [];
  readonly #model = new FakeEmbedder({ id: 'voyage-vendor', fingerprint: 'voyage-vendor:voyage-3.5:1024' });
  /** Every request it answered with the platform's key, oldest first. */
  readonly requests: Array<{ method: 'embed' | 'check'; credential: null }> = [];
  /** Each embed request's input count and input type (a test control). */
  readonly embeds: Array<{ count: number; inputType: string | null }> = [];

  constructor(key: string) {
    this.#key = key;
  }

  /** Test control: the next request fails the way `kind` names, as Voyage sends it (QUESTIONS.md Q3). */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    if (request.headers.get('authorization') !== `Bearer ${this.#key}`)
      return detail(401, 'Provided API key is invalid.');
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/v1/files') {
      this.requests.push({ method: 'check', credential: null });
      return json(200, { object: 'list', data: [], has_more: false });
    }
    if (request.method !== 'POST' || path !== '/v1/embeddings') return detail(404, 'Not Found');
    this.requests.push({ method: 'embed', credential: null });
    const body = (await request.json()) as Record<string, unknown>;
    if (body.model !== MODEL) return detail(400, `Model ${String(body.model)} is not supported.`);
    const inputType = body.input_type ?? null;
    if (inputType !== null && inputType !== 'query' && inputType !== 'document') {
      return detail(400, "input_type must be null, 'query' or 'document'.");
    }
    if (body.truncation !== undefined && typeof body.truncation !== 'boolean')
      return detail(400, 'truncation must be a boolean.');
    if (body.output_dimension !== 1024) return detail(400, 'This fake answers output_dimension 1024 only.');
    if (body.output_dtype !== undefined && body.output_dtype !== 'float')
      return detail(400, 'This fake answers float only.');
    const input = body.input;
    if (
      !Array.isArray(input) ||
      input.length === 0 ||
      !input.every((text) => typeof text === 'string' && text.length > 0)
    ) {
      return detail(400, 'input must be a non-empty list of non-empty strings.');
    }
    if (input.length > MAX_INPUTS) return detail(400, `The batch size limit is ${MAX_INPUTS}.`);
    const tokens = input.reduce((sum: number, text: string) => sum + Math.ceil(text.length / 4), 0);
    if (tokens > MAX_TOKENS) return detail(400, `The max allowed tokens per submitted batch is ${MAX_TOKENS}.`);
    this.embeds.push({ count: input.length, inputType: inputType as string | null });
    const vectors = await this.#model.embed(input as string[]);
    const data = vectors.map((embedding, index) => ({ object: 'embedding', embedding, index })).reverse();
    return json(200, { object: 'list', data, model: MODEL, usage: { total_tokens: tokens } });
  };
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return detail(503, 'Service Unavailable');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      // The form is not documented (QUESTIONS.md Q3): an account with no payment method past its free tokens.
      return detail(403, 'Your free tokens are used up. Please add a payment method to continue.');
    case 'rate_limited':
      return detail(429, 'You have exceeded the rate limit (requests per minute).');
    case 'auth':
      return detail(401, 'Provided API key is invalid.');
    case 'not_found':
      return detail(404, 'Not Found');
    case 'invalid_request':
      return detail(400, 'Invalid request.');
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function detail(status: number, text: string): Response {
  return json(status, { detail: text });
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
