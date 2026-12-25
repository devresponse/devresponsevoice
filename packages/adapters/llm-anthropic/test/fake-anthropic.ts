// An HTTP-level fake of Anthropic's Messages API for the text model's tests, built from the API
// reference: `POST /v1/messages` (`model`, `max_tokens` of at least 1, `system` as a string or text
// blocks, `messages`, `temperature` from 0 to 1) and `GET /v1/models/{model_id}`, both needing
// `x-api-key` and `anthropic-version`. Errors take the reference's shape, `{ type: 'error', error:
// { type, message } }`: an exhausted credit balance is the 400 `invalid_request_error` Anthropic sends.
// Each request is logged with what it asked, read back into a TextRequest's terms: the adapter's own
// JSON instruction block reads back as `format: 'json'`. Made-up keys only.

import type { TextRequest, VendorFailureKind } from '@devresponse/voice-contracts';

export interface FakeAnthropicRequest {
  method: 'complete' | 'check';
  received: Pick<TextRequest, 'system' | 'prompt' | 'maxOutputTokens' | 'temperature' | 'format'> | null;
  body: Record<string, unknown> | null;
}

/** One streamed answer: its text, how it ends, and what ends it early. */
export interface FakeStream {
  text: string;
  /** The stop reason; or `error`, an error event; or `cut`, a stream closed after the text. Default `end_turn`. */
  ends?: 'end_turn' | 'max_tokens' | 'refusal' | 'error' | 'cut';
  /** The type of `error`. Default `overloaded_error`. */
  errorType?: string;
}

export class FakeAnthropic {
  readonly #key: string;
  readonly #model: string;
  readonly #jsonInstruction: string;
  readonly #failures: VendorFailureKind[] = [];
  readonly #replies: string[] = [];
  readonly #streams: FakeStream[] = [];
  #refusesTemperature = false;
  /** Every request it answered, oldest first. */
  readonly requests: FakeAnthropicRequest[] = [];

  constructor(options: { key: string; jsonInstruction: string; model?: string }) {
    this.#key = options.key;
    this.#jsonInstruction = options.jsonInstruction;
    this.#model = options.model ?? 'claude-haiku-5-5';
  }

  /** Test control: the next request fails the way `kind` names, as Anthropic sends it. */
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

  /** Test control: the model refuses `temperature`, as newer models do. */
  refuseTemperature(): void {
    this.#refusesTemperature = true;
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    if (request.headers.get('anthropic-version') === null) {
      return error(400, 'invalid_request_error', 'anthropic-version: header is required');
    }
    if (request.headers.get('x-api-key') !== this.#key) return error(401, 'authentication_error', 'invalid x-api-key');
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === `/v1/models/${this.#model}`) {
      this.requests.push({ method: 'check', received: null, body: null });
      return json(200, { type: 'model', id: this.#model, display_name: 'Claude', created_at: '2026-10-07T00:00:00Z' });
    }
    if (request.method === 'GET' && path.startsWith('/v1/models/'))
      return error(404, 'not_found_error', 'model not found');
    if (request.method !== 'POST' || path !== '/v1/messages') return error(404, 'not_found_error', 'Not found');
    const body = (await request.json()) as Record<string, unknown>;
    if (body.model !== this.#model) return error(404, 'not_found_error', `model: ${String(body.model)}`);
    const maxTokens = body.max_tokens;
    if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1) {
      return error(400, 'invalid_request_error', 'max_tokens: must be greater than or equal to 1');
    }
    const messages = body.messages as Array<{ role?: unknown; content?: unknown }> | undefined;
    const prompt = Array.isArray(messages) ? messages.at(-1)?.content : undefined;
    if (typeof prompt !== 'string' || prompt.length === 0) {
      return error(400, 'invalid_request_error', 'messages: at least one message is required');
    }
    if (body.temperature !== undefined) {
      if (this.#refusesTemperature) {
        return error(400, 'invalid_request_error', '`temperature` is deprecated for this model.');
      }
      if (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 1) {
        return error(400, 'invalid_request_error', 'temperature: range: 0..1');
      }
    }
    const blocks =
      body.system === undefined ? [] : typeof body.system === 'string' ? [body.system] : systemTexts(body.system);
    if (blocks === null) return error(400, 'invalid_request_error', 'system: invalid');
    const asJson = blocks.at(-1) === this.#jsonInstruction;
    const system = asJson ? blocks.slice(0, -1) : blocks;
    const received: FakeAnthropicRequest['received'] = {
      prompt,
      maxOutputTokens: maxTokens,
      format: asJson ? 'json' : 'text',
      ...(system.length === 0 ? {} : { system: system.join('\n') }),
      ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    };
    this.requests.push({ method: 'complete', received, body });
    if (body.stream === true) return streamed(this.#streams.shift() ?? { text: 'pong' }, this.#model);
    const text = this.#replies.shift() ?? (asJson ? '{}' : 'pong');
    return json(200, {
      id: `msg_${this.requests.length}`,
      type: 'message',
      role: 'assistant',
      model: this.#model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: Math.ceil(text.length / 4) },
    });
  };
}

/** The Messages API's streaming events, as its reference lists them, in pieces of a few characters. */
function streamed({ text, ends = 'end_turn', errorType = 'overloaded_error' }: FakeStream, model: string): Response {
  const usage = { input_tokens: 40, cache_read_input_tokens: 8, cache_creation_input_tokens: 2, output_tokens: 1 };
  const events: Array<Record<string, unknown>> = [
    {
      type: 'message_start',
      message: { id: 'msg_stream', type: 'message', role: 'assistant', model, content: [], usage },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'made-up' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'ping' },
    ...(text.match(/[\s\S]{1,9}/gu) ?? []).map((piece) => ({
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: piece },
    })),
  ];
  if (ends === 'error') {
    events.push({ type: 'error', error: { type: errorType, message: 'It failed.' } });
  } else if (ends !== 'cut') {
    events.push(
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: ends, stop_sequence: null },
        usage: { output_tokens: Math.ceil(text.length / 4) + 5 },
      },
      { type: 'message_stop' },
    );
  }
  return serverSentEvents(events);
}

/**
 * The events as a `text/event-stream` body, cut every 50 bytes whatever is there, as a network does:
 * in the middle of a line, or of a character.
 */
function serverSentEvents(events: ReadonlyArray<Record<string, unknown>>): Response {
  const bytes = new TextEncoder().encode(
    events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
  );
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at < bytes.length) controller.enqueue(bytes.slice(at, at + 50));
      else controller.close();
      at += 50;
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function systemTexts(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const texts: string[] = [];
  for (const block of value as Array<{ type?: unknown; text?: unknown }>) {
    if (block.type !== 'text' || typeof block.text !== 'string') return null;
    texts.push(block.text);
  }
  return texts;
}

function failure(kind: VendorFailureKind, request: Request): Promise<Response> | Response {
  switch (kind) {
    case 'unavailable':
      return error(529, 'overloaded_error', 'Overloaded');
    case 'timeout':
      return hangUntilAborted(request);
    case 'quota':
      return error(
        400,
        'invalid_request_error',
        'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
      );
    case 'rate_limited':
      return error(429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit.');
    case 'auth':
      return error(401, 'authentication_error', 'invalid x-api-key');
    case 'not_found':
      return error(404, 'not_found_error', 'Not found');
    case 'invalid_request':
      return error(400, 'invalid_request_error', 'Invalid request');
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function error(status: number, type: string, message: string): Response {
  return json(status, { type: 'error', error: { type, message }, request_id: 'req_fake' });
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
