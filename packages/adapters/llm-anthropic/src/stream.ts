// What the chat models share: one streamed answer over server-sent events, with its time limits, its
// stop signal and its failures read into VendorErrors (7.3; design 21.1). `llm-openai` and
// `llm-anthropic` each hold the same copy of this file, as they do of http.ts (QUESTIONS.md Q1).

import {
  type ChatModelEvent,
  type ChatModelFinish,
  type ChatModelUsage,
  failureKindForStatus,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import type { Classify, Fetch } from './http.ts';

/** What one of the vendor's stream events means. Null: nothing the chat needs. */
export type StreamStep =
  | { text: string }
  | { finish: Exclude<ChatModelFinish, 'stopped'>; usage: ChatModelUsage | null }
  | { failure: VendorFailureKind }
  | null;

export interface StreamRequest {
  adapter: string;
  fetch: Fetch;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  classify: Classify;
  /** Reads one event's JSON. Called for each, in order; it may keep state between them. */
  read: (event: unknown) => StreamStep;
  firstTextTimeoutMs: number;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

/** The longest event kept while its end hasn't arrived; a stream that never ends one is broken. */
const MAX_EVENT_CHARS = 1_000_000;

/**
 * Sends the request and resolves once the answer has its first text, or has ended without one. Rejects
 * with a VendorError for anything that goes wrong before that.
 */
export async function openStream(request: StreamRequest): Promise<AsyncIterable<ChatModelEvent>> {
  const answer = streamAnswer(request);
  const first = await answer.next();
  return resume(first, answer);
}

/** The answer from `first` on. A reader that stops early closes the answer, and so the vendor's stream. */
async function* resume(
  first: IteratorResult<ChatModelEvent, void>,
  rest: AsyncGenerator<ChatModelEvent, void>,
): AsyncGenerator<ChatModelEvent, void> {
  try {
    if (first.done === true) return;
    yield first.value;
    yield* rest;
  } finally {
    await rest.return();
  }
}

async function* streamAnswer(request: StreamRequest): AsyncGenerator<ChatModelEvent, void> {
  const { adapter, signal } = request;
  const controller = new AbortController();
  let late = false;
  let begun = false;
  const giveUp = (): void => {
    late = true;
    controller.abort();
  };
  const stop = (): void => controller.abort();
  const firstText = setTimeout(giveUp, request.firstTextTimeoutMs);
  const whole = setTimeout(giveUp, request.timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted === true) stop();
  const fail = (kind: VendorFailureKind, message: string, extra: { status?: number; retryAfterMs?: number } = {}) =>
    new VendorError({ kind, adapter, message: `${adapter}: ${message}`, ...extra });
  try {
    const response = await request.fetch(
      new Request(request.url, {
        method: 'POST',
        headers: { ...request.headers, accept: 'text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify(request.body),
        signal: controller.signal,
      }),
    );
    if (!response.ok) {
      const body = parse(await response.text());
      const kind =
        request.classify({ status: response.status, body, headers: response.headers }) ??
        failureKindForStatus(response.status);
      const retryAfter = Number(response.headers.get('retry-after') ?? Number.NaN);
      throw fail(kind, `POST ${new URL(request.url).pathname} answered ${response.status}`, {
        status: response.status,
        ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
      });
    }
    if (response.body === null) throw fail('unavailable', 'the answer had no body');
    for await (const event of events(response.body, controller.signal)) {
      if (signal?.aborted === true) break;
      const step = request.read(event);
      if (step === null) continue;
      if ('failure' in step) throw fail(step.failure, 'the vendor ended the answer with an error');
      if ('finish' in step) {
        if (!begun && step.finish !== 'refused') throw fail('unavailable', 'the answer held no text');
        yield { type: 'end', finish: step.finish, usage: step.usage };
        return;
      }
      if (step.text === '') continue;
      clearTimeout(firstText);
      begun = true;
      yield { type: 'text', text: step.text };
    }
    if (signal?.aborted !== true) throw fail('unavailable', 'the answer stopped arriving');
    yield { type: 'end', finish: 'stopped', usage: null };
  } catch (error) {
    if (signal?.aborted === true) {
      yield { type: 'end', finish: 'stopped', usage: null };
      return;
    }
    if (late) throw fail('timeout', 'no answer within its time limit');
    if (error instanceof VendorError) throw error;
    throw new VendorError({ kind: 'unavailable', adapter, message: `${adapter}: the request failed`, cause: error });
  } finally {
    clearTimeout(firstText);
    clearTimeout(whole);
    signal?.removeEventListener('abort', stop);
    // Closes the vendor's stream when the reader left before its end; after the end it does nothing.
    controller.abort();
  }
}

/** The JSON of each server-sent event's data, in order. Data that isn't JSON (`[DONE]`) is skipped. */
async function* events(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<unknown, void> {
  const reader = body.getReader();
  // Ends a read that is waiting, whether or not the body follows the request's own signal.
  const cancel = (): void => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let pending = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true });
      let from = 0;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n', from)) {
        const line = pending.slice(from, pending[end - 1] === '\r' && end > from ? end - 1 : end);
        from = end + 1;
        if (line.startsWith('data:')) data.push(line.slice(5));
        else if (line === '' && data.length > 0) {
          const event = parse(data.join('\n'));
          data = [];
          if (event !== null) yield event;
        }
      }
      pending = pending.slice(from);
      if (done) return;
      if (pending.length > MAX_EVENT_CHARS) throw new Error('an event of the stream never ended');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    // Not awaited: a stream that never ends may never answer either.
    cancel();
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
