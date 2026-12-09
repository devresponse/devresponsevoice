// An HTTP-level fake of OpenAI's embeddings API for the adapter's tests, built from the API
// reference: `POST /v1/embeddings` (at most 2,048 non-empty inputs and 300,000 tokens a request,
// `dimensions`, `encoding_format`; `data[].index` names each input) and `GET /v1/models/{model}`.
// Bearer keys are checked against the credentials the test registers; each request is logged with
// the credential its key belongs to. Vectors come from the contracts' FakeEmbedder (hashed words), so
// texts that share words land near each other, as the suite needs.

import {
  type CredentialRef,
  credentialRef,
  type OpenAiCredential,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { FakeEmbedder } from '@devresponse/voice-contracts/fakes';

const MODEL = 'text-embedding-3-small';
const MAX_INPUTS = 2048;
const MAX_TOKENS = 300_000;

export class FakeOpenAi {
  readonly #keys = new Map<string, CredentialRef>();
  readonly #failures: VendorFailureKind[] = [];
  readonly #model = new FakeEmbedder({ id: 'openai-vendor', fingerprint: 'openai-vendor:text-embedding-3-small:1024' });
  /** Every request it answered, oldest first: `embed` or `check`, and the credential its key belongs to. */
  readonly requests: Array<{ method: 'embed' | 'check'; credential: CredentialRef }> = [];
  /** How many inputs each embeddings request carried (a test control). */
  readonly batchSizes: number[] = [];

  /** Test control: OpenAI takes this credential's key from now on, and keeps taking it. */
  accept(credential: OpenAiCredential): void {
    this.#keys.set(credential.apiKey.reveal(), credentialRef(credential));
  }

  /** Test control: the next request fails the way `kind` names, as OpenAI sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    const key = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    const credential = key === undefined ? undefined : this.#keys.get(key);
    if (credential === undefined)
      return error(401, 'invalid_request_error', 'invalid_api_key', 'Incorrect API key provided.');
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === `/v1/models/${MODEL}`) {
      this.requests.push({ method: 'check', credential });
      return json(200, { id: MODEL, object: 'model', created: 1705948997, owned_by: 'system' });
    }
    if (request.method === 'GET' && path.startsWith('/v1/models/')) {
      return error(404, 'invalid_request_error', 'model_not_found', 'The model does not exist.');
    }
    if (request.method !== 'POST' || path !== '/v1/embeddings')
      return error(404, 'invalid_request_error', null, 'Unknown path.');
    this.requests.push({ method: 'embed', credential });
    const body = (await request.json()) as Record<string, unknown>;
    if (body.model !== MODEL)
      return error(404, 'invalid_request_error', 'model_not_found', 'The model does not exist.');
    if (body.dimensions !== 1024)
      return error(400, 'invalid_request_error', null, 'This fake answers 1024 dimensions only.');
    if (body.encoding_format !== undefined && body.encoding_format !== 'float') {
      return error(400, 'invalid_request_error', null, 'encoding_format is float or base64.');
    }
    const input = body.input;
    if (
      !Array.isArray(input) ||
      input.length === 0 ||
      !input.every((text) => typeof text === 'string' && text.length > 0)
    ) {
      return error(400, 'invalid_request_error', null, "'$.input' is invalid.");
    }
    if (input.length > MAX_INPUTS) return error(400, 'invalid_request_error', null, `at most ${MAX_INPUTS} inputs`);
    const tokens = input.reduce((sum: number, text: string) => sum + Math.ceil(text.length / 4), 0);
    if (tokens > MAX_TOKENS) return error(400, 'invalid_request_error', 'max_tokens_per_request', 'Too many tokens.');
    this.batchSizes.push(input.length);
    const vectors = await this.#model.embed(input as string[]);
    // Answered in reverse order: `index` says which input each vector is.
    const data = vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })).reverse();
    return json(200, { object: 'list', data, model: MODEL, usage: { prompt_tokens: tokens, total_tokens: tokens } });
  };
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return error(503, 'server_error', null, 'The server is overloaded or not ready yet.');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      return error(
        429,
        'insufficient_quota',
        'insufficient_quota',
        'You exceeded your current quota, please check your plan and billing details.',
      );
    case 'rate_limited':
      return error(429, 'requests', 'rate_limit_exceeded', 'Rate limit reached for requests.');
    case 'auth':
      return error(401, 'invalid_request_error', 'invalid_api_key', 'Incorrect API key provided.');
    case 'not_found':
      return error(404, 'invalid_request_error', 'model_not_found', 'The model does not exist.');
    case 'invalid_request':
      return error(400, 'invalid_request_error', null, 'Invalid request.');
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, type: string, code: string | null, message: string): Response {
  return json(status, { error: { message, type, param: null, code } });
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
