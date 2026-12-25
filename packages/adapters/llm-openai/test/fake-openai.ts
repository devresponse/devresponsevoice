// An HTTP-level fake of OpenAI's Responses API for the text model's tests, built from the API
// reference: `POST /v1/responses` (`model`, `instructions`, `input` as messages, `max_output_tokens`
// of at least 16, `temperature`, `reasoning.effort`, `text.format` with `json_object` needing the word
// JSON in the input, `store`) and `GET /v1/models/{model}`. Bearer keys are checked against the
// credentials the test registers, and an `OpenAI-Project` header must name the key's project; each
// request is logged with the credential its key belongs to and what it asked, read back into a
// TextRequest's terms. Made-up keys only.

import {
  type CredentialRef,
  credentialRef,
  type OpenAiCredential,
  type TextRequest,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';

export interface FakeOpenAiRequest {
  method: 'complete' | 'check';
  credential: CredentialRef;
  received: Pick<TextRequest, 'system' | 'prompt' | 'maxOutputTokens' | 'temperature' | 'format'> | null;
  /** The raw request body, for the adapter's own tests. */
  body: Record<string, unknown> | null;
}

/** One streamed answer: its text, how it ends, and what ends it early. */
export interface FakeStream {
  text: string;
  /** Default `completed`. `cut` closes the stream after the text; `hang` never sends another event. */
  ends?: 'completed' | 'max_output_tokens' | 'content_filter' | 'refusal' | 'failed' | 'cut' | 'hang';
  /** The error code of `failed`. Default `server_error`. */
  code?: string;
}

export class FakeOpenAi {
  readonly #model: string;
  readonly #keys = new Map<string, { ref: CredentialRef; projectId: string }>();
  readonly #failures: VendorFailureKind[] = [];
  readonly #replies: string[] = [];
  readonly #streams: FakeStream[] = [];
  #refusesTemperature = false;
  /** Every request it answered, oldest first. */
  readonly requests: FakeOpenAiRequest[] = [];

  constructor(model = 'gpt-6-luna') {
    this.#model = model;
  }

  /** Test control: OpenAI takes this credential's key from now on, and keeps taking it. */
  accept(credential: OpenAiCredential): void {
    this.#keys.set(credential.apiKey.reveal(), { ref: credentialRef(credential), projectId: credential.projectId });
  }

  /** Test control: the next request fails the way `kind` names, as OpenAI sends it. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** Test control: the model's next answer is exactly `text`. */
  reply(text: string): void {
    this.#replies.push(text);
  }

  /** Test control: the model's next streamed answer. */
  stream(answer: FakeStream): void {
    this.#streams.push(answer);
  }

  /** Test control: the model refuses `temperature`, as reasoning models do. */
  refuseTemperature(): void {
    this.#refusesTemperature = true;
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    const key = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    const account = key === undefined ? undefined : this.#keys.get(key);
    if (account === undefined)
      return error(401, 'invalid_request_error', 'invalid_api_key', 'Incorrect API key provided.');
    const project = request.headers.get('openai-project');
    if (project !== null && project !== account.projectId) {
      return error(401, 'invalid_request_error', 'invalid_project', 'The project does not match the key.');
    }
    const credential = account.ref;
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === `/v1/models/${this.#model}`) {
      this.requests.push({ method: 'check', credential, received: null, body: null });
      return json(200, { id: this.#model, object: 'model', created: 1765000000, owned_by: 'openai' });
    }
    if (request.method === 'GET' && path.startsWith('/v1/models/')) {
      return error(404, 'invalid_request_error', 'model_not_found', 'The model does not exist.');
    }
    if (request.method !== 'POST' || path !== '/v1/responses')
      return error(404, 'invalid_request_error', null, 'Unknown path.');
    const body = (await request.json()) as Record<string, unknown>;
    if (body.model !== this.#model)
      return error(404, 'invalid_request_error', 'model_not_found', 'The model does not exist.');
    const input = body.input;
    if (!Array.isArray(input) || input.length === 0)
      return error(400, 'invalid_request_error', null, "'input' is invalid.");
    const messages = input as Array<{ role?: unknown; content?: unknown }>;
    const user = messages.filter((m) => m.role === 'user');
    const prompt = user.at(-1)?.content;
    if (typeof prompt !== 'string' || prompt.length === 0)
      return error(400, 'invalid_request_error', null, "'input' is invalid.");
    const max = body.max_output_tokens;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 16) {
      return error(400, 'invalid_request_error', 'integer_below_min_value', "'max_output_tokens' must be at least 16.");
    }
    if (body.temperature !== undefined && this.#refusesTemperature) {
      return error(
        400,
        'invalid_request_error',
        'unsupported_parameter',
        "Unsupported parameter: 'temperature' is not supported with this model.",
        'temperature',
      );
    }
    const formatType = (body.text as { format?: { type?: unknown } } | undefined)?.format?.type;
    const asJson = formatType === 'json_object';
    const allText = `${String(body.instructions ?? '')} ${messages.map((m) => String(m.content ?? '')).join(' ')}`;
    if (asJson && !/json/i.test(allText)) {
      return error(
        400,
        'invalid_request_error',
        null,
        "'messages' must contain the word 'json' in some form, to use 'text.format' of type 'json_object'.",
      );
    }
    const received: FakeOpenAiRequest['received'] = {
      prompt,
      maxOutputTokens: max,
      format: asJson ? 'json' : 'text',
      ...(typeof body.instructions === 'string' ? { system: body.instructions } : {}),
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    };
    this.requests.push({ method: 'complete', credential, received, body });
    if (body.stream === true) return streamed(this.#streams.shift() ?? { text: 'pong' }, this.#model, allText.length);
    const text = this.#replies.shift() ?? (asJson ? '{}' : 'pong');
    return json(200, {
      id: `resp_${this.requests.length}`,
      object: 'response',
      status: 'completed',
      model: this.#model,
      output: [
        { id: `rs_${this.requests.length}`, type: 'reasoning', summary: [] },
        {
          id: `msg_${this.requests.length}`,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }],
        },
      ],
      usage: { input_tokens: Math.ceil(allText.length / 4), output_tokens: Math.ceil(text.length / 4) },
    });
  };
}

/** The Responses API's streaming events, as its reference lists them, in pieces of a few characters. */
function streamed(
  { text, ends = 'completed', code = 'server_error' }: FakeStream,
  model: string,
  asked: number,
): Response {
  const usage = {
    input_tokens: Math.ceil(asked / 4) + 8,
    input_tokens_details: { cached_tokens: 8 },
    output_tokens: Math.ceil(text.length / 4) + 5,
    output_tokens_details: { reasoning_tokens: 5 },
  };
  const base = { id: 'resp_stream', object: 'response', model };
  const events: Array<Record<string, unknown>> = [
    { type: 'response.created', response: { ...base, status: 'in_progress', output: [], usage: null } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } },
    ...(text.match(/[\s\S]{1,9}/gu) ?? []).map((delta) => ({
      type: 'response.output_text.delta',
      item_id: 'msg_1',
      output_index: 1,
      content_index: 0,
      delta,
    })),
  ];
  const content = ends === 'refusal' ? [{ type: 'refusal', refusal: 'No.' }] : [{ type: 'output_text', text }];
  const output = [{ id: 'msg_1', type: 'message', role: 'assistant', content }];
  if (ends === 'completed' || ends === 'refusal') {
    events.push({ type: 'response.completed', response: { ...base, status: 'completed', output, usage } });
  } else if (ends === 'max_output_tokens' || ends === 'content_filter') {
    const response = { ...base, status: 'incomplete', incomplete_details: { reason: ends }, output, usage };
    events.push({ type: 'response.incomplete', response });
  } else if (ends === 'failed') {
    const response = { ...base, status: 'failed', error: { code, message: 'It failed.' }, output: [], usage: null };
    events.push({ type: 'response.failed', response });
  }
  return serverSentEvents(events, ends !== 'hang');
}

/**
 * The events as a `text/event-stream` body, cut every 50 bytes whatever is there, as a network does:
 * in the middle of a line, or of a character.
 */
function serverSentEvents(events: ReadonlyArray<Record<string, unknown>>, closes: boolean): Response {
  const bytes = new TextEncoder().encode(
    events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  );
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at < bytes.length) controller.enqueue(bytes.slice(at, at + 50));
      else if (closes) controller.close();
      at += 50;
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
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

function error(
  status: number,
  type: string,
  code: string | null,
  message: string,
  param: string | null = null,
): Response {
  return json(status, { error: { message, type, param, code } });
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
