// An HTTP-level fake of Cohere's API for the adapter's tests, built from the API reference:
// `POST /v2/embed` (at most 96 texts, `input_type` required for v3 models and later,
// `embedding_types`, `output_dimension` of 256, 512, 1024 or 1536 for embed-v4.0) and
// `GET /v1/models/{model}`. Errors are `{ "message": ... }` with the statuses of Cohere's errors
// reference (402 for a billing limit). Vectors come from the contracts' FakeEmbedder (hashed words),
// scaled away from unit length so the adapter's normalizing is tested.

import type { VendorFailureKind } from '@devresponse/voice-contracts';
import { FakeEmbedder } from '@devresponse/voice-contracts/fakes';

const MODEL = 'embed-v4.0';
const MAX_TEXTS = 96;
const INPUT_TYPES = new Set(['search_document', 'search_query', 'classification', 'clustering']);

export class FakeCohere {
  readonly #key: string;
  readonly #failures: VendorFailureKind[] = [];
  readonly #model = new FakeEmbedder({ id: 'cohere-vendor', fingerprint: 'cohere-vendor:embed-v4.0:1024' });
  /** Every request it answered with the platform's key, oldest first. */
  readonly requests: Array<{ method: 'embed' | 'check'; credential: null }> = [];
  /** Each embed request's text count and input type (a test control). */
  readonly embeds: Array<{ count: number; inputType: string }> = [];

  constructor(key: string) {
    this.#key = key;
  }

  /** Test control: the next request fails the way `kind` names, as Cohere sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    if (request.headers.get('authorization') !== `Bearer ${this.#key}`) return message(401, 'invalid api token');
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === `/v1/models/${MODEL}`) {
      this.requests.push({ method: 'check', credential: null });
      return json(200, { name: MODEL, endpoints: ['embed'], finetuned: false, context_length: 128000 });
    }
    if (request.method !== 'POST' || path !== '/v2/embed') return message(404, 'not found');
    this.requests.push({ method: 'embed', credential: null });
    const body = (await request.json()) as Record<string, unknown>;
    if (body.model !== MODEL) return message(404, `model '${String(body.model)}' not found`);
    if (typeof body.input_type !== 'string' || !INPUT_TYPES.has(body.input_type)) {
      return message(400, 'invalid request: input_type must be specified for embed-v4.0');
    }
    if (!Array.isArray(body.embedding_types) || !body.embedding_types.includes('float')) {
      return message(400, 'this fake answers float embeddings only');
    }
    if (body.truncate !== undefined && !['NONE', 'START', 'END'].includes(String(body.truncate))) {
      return message(400, 'invalid request: truncate must be NONE, START or END');
    }
    if (body.output_dimension !== 1024) return message(400, 'this fake answers output_dimension 1024 only');
    const texts = body.texts;
    if (
      !Array.isArray(texts) ||
      texts.length === 0 ||
      !texts.every((text) => typeof text === 'string' && text.length > 0)
    ) {
      return message(400, 'invalid request: texts must be a list of non-empty strings');
    }
    if (texts.length > MAX_TEXTS) return message(400, `invalid request: texts can have at most ${MAX_TEXTS} items`);
    this.embeds.push({ count: texts.length, inputType: body.input_type });
    const vectors = await this.#model.embed(texts as string[]);
    return json(200, {
      id: `embed-${this.embeds.length}`,
      embeddings: { float: vectors.map((vector) => vector.map((value) => value * 2.5)) },
      texts,
      meta: { api_version: { version: '2' }, billed_units: { input_tokens: texts.length } },
    });
  };
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return message(503, 'service unavailable');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      return message(402, 'Please add or update your payment method to continue: your billing limit was reached.');
    case 'rate_limited':
      return message(429, 'You are using a Trial key, which is limited to 40 API calls / minute.');
    case 'auth':
      return message(401, 'invalid api token');
    case 'not_found':
      return message(404, 'not found');
    case 'invalid_request':
      return message(400, 'invalid request');
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function message(status: number, text: string): Response {
  return json(status, { message: text });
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
