// The public chat API (design 21.3), as the panel uses it. The types are the contracts'; their schemas
// stay on the server, so that no validator is downloaded.

import type {
  ChatLanguage,
  ChatPublicMessage,
  ChatSession,
  ChatStreamEvent,
  ChatWidgetPublic,
} from '@devresponse/voice-contracts';
import { readEvents } from './sse.ts';

/** What the panel's page carries (packages/chat, src/assets.ts). */
export interface FrameData {
  widget: ChatWidgetPublic;
  message_max_chars: number;
  human_check: { script: string; object: string } | null;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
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
      throw new ApiError(res.status);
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

  async messages(token: string): Promise<ChatPublicMessage[]> {
    const res = await this.#ask('messages', { headers: { authorization: `Bearer ${token}` } });
    return ((await res.json()) as { items: ChatPublicMessage[] }).items;
  }

  async *send(session: ChatSession, message: { id: string; text: string }): AsyncGenerator<ChatStreamEvent> {
    const res = await this.#ask('messages', {
      method: 'POST',
      headers: { authorization: `Bearer ${session.session_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        threadId: session.conversation_id,
        runId: message.id,
        state: {},
        messages: [{ id: message.id, role: 'user', content: message.text }],
        tools: [],
        context: [],
        forwardedProps: {},
      }),
    });
    if (res.body === null) throw new ApiError(502);
    for await (const event of readEvents(res.body)) yield event as ChatStreamEvent;
  }
}
