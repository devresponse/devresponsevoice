// Anthropic, the fallback model of text chats (design 21.1; dependency `llm.chat`), over the Messages
// API, streamed. It runs on the platform's own key and ignores any binding, as the text model does.

import {
  type ChatModel,
  type ChatModelAnswer,
  type ChatModelRequest,
  type ChatModelUsage,
  chatRequestProblem,
  Secret,
  VendorError,
} from '@devresponse/voice-contracts';
import { ANTHROPIC_API_VERSION, classify } from './account.ts';
import { env } from './env.ts';
import { type Fetch, field, requestJson, withoutTrailingSlashes } from './http.ts';
import { ANTHROPIC_DEFAULT_CHAT_MODEL } from './model.ts';
import { openStream, type StreamStep } from './stream.ts';

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const ANTHROPIC_CHAT_MODEL_ID = 'anthropic';

/**
 * Added to the request's `maxOutputTokens`: the model thinks before it answers, and its thinking counts
 * in `max_tokens` (QUESTIONS.md Q9).
 */
export const ANTHROPIC_THINKING_TOKENS = 1_000;

export interface AnthropicChatModelSettings {
  /** The platform's key (`ANTHROPIC_API_KEY`); without it every call fails as `auth`. */
  apiKey?: Secret | undefined;
  /** `ANTHROPIC_CHAT_MODEL`. Default `claude-haiku-5-5`. */
  model?: string;
  /** Default `https://api.anthropic.com`. */
  baseUrl?: string;
  fetch?: Fetch;
  /** Default 10,000. */
  checkTimeoutMs?: number;
}

/** The settings in the environment (src/env.ts). */
export function anthropicChatSettingsFromEnv(
  source?: Readonly<Record<string, string | undefined>>,
): Pick<AnthropicChatModelSettings, 'apiKey' | 'model'> {
  const values = env.read(source);
  return {
    apiKey: values.ANTHROPIC_API_KEY === undefined ? undefined : new Secret(values.ANTHROPIC_API_KEY),
    model: values.ANTHROPIC_CHAT_MODEL,
  };
}

export class AnthropicChatModel implements ChatModel {
  readonly id = ANTHROPIC_CHAT_MODEL_ID;
  readonly vendor = null;
  readonly model: string;
  readonly #settings: AnthropicChatModelSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;

  constructor(settings: AnthropicChatModelSettings) {
    this.#settings = settings;
    this.model = settings.model ?? ANTHROPIC_DEFAULT_CHAT_MODEL;
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? 'https://api.anthropic.com');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  async open(request: ChatModelRequest): Promise<ChatModelAnswer> {
    const problem = chatRequestProblem(request);
    if (problem !== null) {
      throw new VendorError({ kind: 'invalid_request', adapter: this.id, message: `${this.id}: ${problem}` });
    }
    const events = await openStream({
      adapter: this.id,
      fetch: this.#fetch,
      url: `${this.#baseUrl}/v1/messages`,
      headers: this.#headers(),
      classify,
      read: eventReader(),
      firstTextTimeoutMs: request.firstTextTimeoutMs,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      body: {
        model: this.model,
        max_tokens: request.maxOutputTokens + ANTHROPIC_THINKING_TOKENS,
        system: request.system,
        messages: turnsFrom(request),
        output_config: { effort: 'low' },
        stream: true,
      },
    });
    return { model: this.model, paidBy: 'deployment', events };
  }

  /** Reads the model, which asks it nothing (13.4). */
  async check(): Promise<void> {
    await requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.checkTimeoutMs ?? 10_000,
      method: 'GET',
      url: `${this.#baseUrl}/v1/models/${encodeURIComponent(this.model)}`,
      headers: this.#headers(),
      classify,
    });
  }

  #headers(): Record<string, string> {
    const key = this.#settings.apiKey;
    if (key === undefined) {
      throw new VendorError({ kind: 'auth', adapter: this.id, message: `${this.id}: ANTHROPIC_API_KEY is not set` });
    }
    return { 'x-api-key': key.reveal(), 'anthropic-version': ANTHROPIC_API_VERSION };
  }
}

/** The turns as messages, from the first visitor's: the API's first message must be the user's. */
function turnsFrom({ turns }: ChatModelRequest): Array<{ role: 'user' | 'assistant'; content: string }> {
  const first = turns.findIndex((turn) => turn.role === 'visitor');
  return turns
    .slice(first)
    .map((turn) => ({ role: turn.role === 'visitor' ? 'user' : 'assistant', content: turn.text }));
}

/** Reads one stream's events (API reference, "Streaming messages"): usage comes in two of them. */
function eventReader(): (event: unknown) => StreamStep {
  let input: Omit<ChatModelUsage, 'outputTokens'> | null = null;
  return (event) => {
    switch (field(event, 'type')) {
      case 'message_start': {
        const usage = field(field(event, 'message'), 'usage');
        const uncached = field(usage, 'input_tokens');
        if (typeof uncached === 'number') {
          const cached = countOf(field(usage, 'cache_read_input_tokens'));
          const written = countOf(field(usage, 'cache_creation_input_tokens'));
          input = { inputTokens: uncached + cached + written, cachedInputTokens: cached };
        }
        return null;
      }
      case 'content_block_delta': {
        const delta = field(event, 'delta');
        const text = field(delta, 'text');
        return field(delta, 'type') === 'text_delta' && typeof text === 'string' ? { text } : null;
      }
      case 'message_delta': {
        const reason = field(field(event, 'delta'), 'stop_reason');
        if (typeof reason !== 'string') return null;
        const output = field(field(event, 'usage'), 'output_tokens');
        return {
          finish: reason === 'refusal' ? 'refused' : reason === 'max_tokens' ? 'length' : 'complete',
          usage: input === null || typeof output !== 'number' ? null : { ...input, outputTokens: output },
        };
      }
      case 'error':
        switch (field(field(event, 'error'), 'type')) {
          case 'billing_error':
            return { failure: 'quota' };
          case 'rate_limit_error':
            return { failure: 'rate_limited' };
          default:
            return { failure: 'unavailable' };
        }
      default:
        return null;
    }
  };
}

function countOf(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

/** Anthropic's chat model, which the adapter lookup registers for `llm.chat` as `anthropic`. */
export function createAnthropicChatModel(
  settings: AnthropicChatModelSettings = anthropicChatSettingsFromEnv(),
): ChatModel {
  return new AnthropicChatModel(settings);
}
