// OpenAI as the model that answers text chats (design 21.1; dependency `llm.chat`), over the Responses
// API, streamed. It runs on the same credentials as the text model (index.ts), by the same binding.

import {
  type ChatModel,
  type ChatModelAnswer,
  type ChatModelRequest,
  type ChatModelUsage,
  type CredentialBinding,
  type CredentialResolver,
  chatRequestProblem,
  VendorError,
  type VendorFailureKind,
} from '@devresponse/voice-contracts';
import { classify, credentialOf, headersOf, QUOTA_CODES } from './account.ts';
import { env } from './env.ts';
import { type Fetch, field, requestJson, withoutTrailingSlashes } from './http.ts';
import { OPENAI_DEFAULT_CHAT_MODEL } from './model.ts';
import { openStream, type StreamStep } from './stream.ts';

/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const OPENAI_CHAT_MODEL_ID = 'openai';

/**
 * Added to the request's `maxOutputTokens`: OpenAI counts the model's reasoning in
 * `max_output_tokens`, so without it a short limit could be spent before the first word
 * (QUESTIONS.md Q8). Not added with effort `none` or `omit`.
 */
export const OPENAI_REASONING_TOKENS = 1_000;

export type OpenAiChatEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'omit';

export interface OpenAiChatModelSettings {
  /** W1-CRED's resolver, as OpenAiTextModelSettings. */
  credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'>;
  bind?: CredentialBinding | undefined;
  /** `OPENAI_CHAT_MODEL`. Default `gpt-6.2-sol` (Yuri, 25 December 2026: start with Sol). */
  model?: string;
  /** `OPENAI_CHAT_REASONING_EFFORT`. Default `low` (QUESTIONS.md Q8). */
  reasoningEffort?: OpenAiChatEffort;
  /** Default `https://api.openai.com/v1`. */
  baseUrl?: string;
  fetch?: Fetch;
  /** Default 10,000. */
  checkTimeoutMs?: number;
}

export class OpenAiChatModel implements ChatModel {
  readonly id = OPENAI_CHAT_MODEL_ID;
  readonly vendor = 'openai' as const;
  readonly model: string;
  readonly #settings: OpenAiChatModelSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;

  constructor(settings: OpenAiChatModelSettings) {
    this.#settings = settings;
    this.model = settings.model ?? OPENAI_DEFAULT_CHAT_MODEL;
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? 'https://api.openai.com/v1');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  async open(request: ChatModelRequest): Promise<ChatModelAnswer> {
    const problem = chatRequestProblem(request);
    if (problem !== null) {
      throw new VendorError({ kind: 'invalid_request', adapter: this.id, message: `${this.id}: ${problem}` });
    }
    const credential = await credentialOf(this.#settings, this.id);
    const effort = this.#settings.reasoningEffort ?? 'low';
    const reasons = effort !== 'none' && effort !== 'omit';
    const events = await openStream({
      adapter: this.id,
      fetch: this.#fetch,
      url: `${this.#baseUrl}/responses`,
      headers: headersOf(credential),
      classify,
      read: readEvent,
      firstTextTimeoutMs: request.firstTextTimeoutMs,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      body: {
        model: this.model,
        instructions: request.system,
        input: request.turns.map((turn) => ({
          role: turn.role === 'visitor' ? 'user' : 'assistant',
          content: turn.text,
        })),
        max_output_tokens: request.maxOutputTokens + (reasons ? OPENAI_REASONING_TOKENS : 0),
        ...(effort === 'omit' ? {} : { reasoning: { effort } }),
        stream: true,
        // Visitors' words stay out of OpenAI's stored responses (QUESTIONS.md Q5).
        store: false,
      },
    });
    return { model: this.model, paidBy: credential.source === 'org' ? 'org' : 'deployment', events };
  }

  /** Reads the model, which asks it nothing (13.4). */
  async check(): Promise<void> {
    await requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.checkTimeoutMs ?? 10_000,
      method: 'GET',
      url: `${this.#baseUrl}/models/${encodeURIComponent(this.model)}`,
      headers: headersOf(await credentialOf(this.#settings, this.id)),
      classify,
    });
  }
}

/** One event of a streamed response (API reference, "Streaming events"). */
function readEvent(event: unknown): StreamStep {
  const response = field(event, 'response');
  switch (field(event, 'type')) {
    case 'response.output_text.delta': {
      const delta = field(event, 'delta');
      return typeof delta === 'string' ? { text: delta } : null;
    }
    case 'response.completed':
      return { finish: refused(response) ? 'refused' : 'complete', usage: usageOf(response) };
    case 'response.incomplete': {
      const reason = field(field(response, 'incomplete_details'), 'reason');
      return { finish: reason === 'content_filter' ? 'refused' : 'length', usage: usageOf(response) };
    }
    case 'response.failed':
      return { failure: failureKind(field(field(response, 'error'), 'code')) };
    case 'error':
      return { failure: failureKind(field(event, 'code') ?? field(field(event, 'error'), 'code')) };
    default:
      return null;
  }
}

function failureKind(code: unknown): VendorFailureKind {
  if (typeof code !== 'string') return 'unavailable';
  if (QUOTA_CODES.has(code)) return 'quota';
  return code === 'rate_limit_exceeded' ? 'rate_limited' : 'unavailable';
}

/** Whether the model refused: a message whose content is a refusal, with no answer. */
function refused(response: unknown): boolean {
  const output = field(response, 'output');
  if (!Array.isArray(output)) return false;
  return output.some((item) => {
    const content = field(item, 'content');
    return Array.isArray(content) && content.some((part) => field(part, 'type') === 'refusal');
  });
}

function usageOf(response: unknown): ChatModelUsage | null {
  const usage = field(response, 'usage');
  const input = field(usage, 'input_tokens');
  const output = field(usage, 'output_tokens');
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  const cached = field(field(usage, 'input_tokens_details'), 'cached_tokens');
  return { inputTokens: input, cachedInputTokens: typeof cached === 'number' ? cached : 0, outputTokens: output };
}

/** The factory the adapter lookup registers for `llm.chat` as `openai`, one model per binding. */
export function openAiChatModelFactory(
  settings: Omit<OpenAiChatModelSettings, 'bind'>,
): (bind: CredentialBinding | undefined) => ChatModel {
  const values = env.read();
  const resolved = {
    model: values.OPENAI_CHAT_MODEL,
    reasoningEffort: values.OPENAI_CHAT_REASONING_EFFORT,
    ...settings,
  };
  return (bind) => new OpenAiChatModel({ ...resolved, bind });
}
