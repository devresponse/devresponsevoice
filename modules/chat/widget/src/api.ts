// The public chat API (design 21.3), as the panel uses it. The types are the contracts'; their schemas
// stay on the server, so that no validator is downloaded.

import type {
  ChatLanguage,
  ChatPublicMessages,
  ChatRequestInput,
  ChatSession,
  ChatStreamEvent,
  ChatWidgetPublic,
} from '@devresponse/voice-contracts';
import { readEvents } from './sse.ts';

/** What the panel's page carries (modules/chat/service, src/assets.ts). */
export interface FrameData {
  widget: ChatWidgetPublic;
  message_max_chars: number;
  human_check: { object: string } | null;
}

export class ApiError extends Error {
  readonly status: number;
  /** A limit that waiting doesn't lift: the chat has all the messages it can hold. */
  readonly full: boolean;
  constructor(status: number, full = false) {
    super(`HTTP ${status}`);
    this.status = status;
    this.full = full;
  }
}

export class ChatApi {
  readonly #base: string;
  readonly #fetch: typeof fetch;

  /** `base` is the address of `/chat/v1/`. */
  constructor(base: string, fetcher: typeof fetch = (...args) => fetch(...args)) {
    this.#base = base;
    this.#fetch = fetcher;
  }

  async #ask(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.#fetch(new URL(path, this.#base), init);
    if (!res.ok) {
      await res.body?.cancel();
      // Every limit that passes says when.
      throw new ApiError(res.status, res.status === 429 && !res.headers.has('retry-after'));
    }
    return res;
  }

  async start(input: {
    widget_key: string;
    language: ChatLanguage;
    page_url?: string;
    human_check_token?: string;
  }): Promise<ChatSession> {
    const res = await this.#ask('sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    return (await res.json()) as ChatSession;
  }

  /** The conversation from after `after` on. */
  async messages(token: string, after = 0): Promise<ChatPublicMessages> {
    const res = await this.#ask(`messages?after=${after}`, { headers: { authorization: `Bearer ${token}` } });
    return (await res.json()) as ChatPublicMessages;
  }

  #post(token: string, path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.#ask(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async request(token: string, input: ChatRequestInput): Promise<ChatPublicMessages> {
    return (await (await this.#post(token, 'requests', input)).json()) as ChatPublicMessages;
  }

  async rate(token: string, id: string, helpful: boolean | null): Promise<void> {
    await this.#post(token, `messages/${encodeURIComponent(id)}/rating`, { helpful });
  }

  async *send(
    session: ChatSession,
    message: { id: string; text: string },
    signal?: AbortSignal,
  ): AsyncGenerator<ChatStreamEvent> {
    const res = await this.#post(
      session.session_token,
      'messages',
      {
        threadId: session.conversation_id,
        runId: message.id,
        state: {},
        messages: [{ id: message.id, role: 'user', content: message.text }],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      signal,
    );
    if (res.body === null) throw new ApiError(502);
    for await (const event of readEvents(res.body)) yield event as ChatStreamEvent;
  }
}
