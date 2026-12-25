// A scripted ChatModel for tests (design 21; `llm.chat`). It answers with the queued answers in order,
// then with its default, a few characters at a time. Like FakeTextModel, one vendor side serves every
// instance `bound()` makes; it records whose binding each request came through.

import {
  type ChatModel,
  type ChatModelAnswer,
  type ChatModelEvent,
  type ChatModelFinish,
  type ChatModelRequest,
  chatRequestProblem,
} from '../vendors/chat-model.ts';
import type { Vendor } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

/** One scripted answer. */
export interface FakeChatAnswer {
  text: string;
  finish?: ChatModelFinish;
  /** Throws a VendorError of this kind after the text, as a stream that breaks. */
  breaksWith?: VendorFailureKind;
}

export interface FakeChatModelOptions {
  /** Default `fake`. */
  id?: string;
  /** Default null: a vendor that holds no organization credentials. */
  vendor?: Vendor | null;
  /** The answer when none is queued. */
  respond?: (request: ChatModelRequest) => string | Promise<string>;
}

interface Side {
  respond: (request: ChatModelRequest) => string | Promise<string>;
  queue: FakeChatAnswer[];
  requests: Array<{ request: ChatModelRequest; bind: CredentialBinding | undefined }>;
  failures: VendorFailureKind[];
  /** Streams a reader left before their end. */
  abandoned: number;
}

const PIECE = 12;

/** Test controls: `bound`, `answer`, `respondWith`, `failNext`, `requests`, `abandoned`. */
export class FakeChatModel implements ChatModel {
  readonly id: string;
  readonly vendor: Vendor | null;
  /** The model ID its answers name. */
  readonly model = 'fake-chat-1';
  #bind: CredentialBinding | undefined;
  #side: Side;

  constructor(options: FakeChatModelOptions = {}) {
    this.id = options.id ?? 'fake';
    this.vendor = options.vendor ?? null;
    this.#side = {
      respond: options.respond ?? ((request) => `fake answer to: ${request.turns.at(-1)?.text ?? ''}`),
      queue: [],
      requests: [],
      failures: [],
      abandoned: 0,
    };
  }

  async open(request: ChatModelRequest): Promise<ChatModelAnswer> {
    this.#side.requests.push({ request: { ...request, turns: [...request.turns] }, bind: this.#bind });
    this.#failIfPlanned();
    const problem = chatRequestProblem(request);
    if (problem !== null) throw this.#error('invalid_request', problem);
    const scripted = this.#side.queue.shift() ?? { text: await this.#side.respond(request) };
    return { model: this.model, paidBy: 'deployment', events: this.#events(scripted, request) };
  }

  async check(): Promise<void> {
    this.#failIfPlanned();
  }

  /** Test control: this model as the adapter lookup returns it for `bind`, over the same vendor side. */
  bound(bind?: CredentialBinding): FakeChatModel {
    const instance = new FakeChatModel({ id: this.id, vendor: this.vendor });
    instance.#side = this.#side;
    instance.#bind = bind;
    return instance;
  }

  /** Test control: queues answers, used in order before the default. */
  answer(...answers: Array<string | FakeChatAnswer>): void {
    this.#side.queue.push(...answers.map((answer) => (typeof answer === 'string' ? { text: answer } : answer)));
  }

  /** Test control: replaces the default answer. */
  respondWith(respond: (request: ChatModelRequest) => string | Promise<string>): void {
    this.#side.respond = respond;
  }

  /** Test control: the next request, `open` or `check`, rejects with this kind. */
  failNext(kind: VendorFailureKind, times = 1): void {
    for (let i = 0; i < times; i += 1) this.#side.failures.push(kind);
  }

  /** Test control: every request `open` received, oldest first, with the binding it came through. */
  get requests(): ReadonlyArray<{ request: ChatModelRequest; bind: CredentialBinding | undefined }> {
    return this.#side.requests;
  }

  /** Test control: how many answers a reader left before their end. */
  get abandoned(): number {
    return this.#side.abandoned;
  }

  async *#events(scripted: FakeChatAnswer, request: ChatModelRequest): AsyncGenerator<ChatModelEvent> {
    let ended = false;
    try {
      const characters = Array.from(scripted.text);
      for (let at = 0; at < characters.length; at += PIECE) {
        if (request.signal?.aborted === true) {
          ended = true;
          yield { type: 'end', finish: 'stopped', usage: null };
          return;
        }
        yield { type: 'text', text: characters.slice(at, at + PIECE).join('') };
      }
      ended = true;
      if (scripted.breaksWith !== undefined) throw this.#error(scripted.breaksWith, 'the stream broke');
      yield {
        type: 'end',
        finish: scripted.finish ?? 'complete',
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: Math.max(1, Math.ceil(characters.length / 4)) },
      };
    } finally {
      if (!ended) this.#side.abandoned += 1;
    }
  }

  #failIfPlanned(): void {
    const kind = this.#side.failures.shift();
    if (kind !== undefined) throw this.#error(kind, `injected ${kind} failure`);
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message: `${this.id}: ${message}` });
  }
}
