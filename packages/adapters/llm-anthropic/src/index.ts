// Anthropic, the fallback model of LLM jobs such as call summaries and translations (7.1), as a
// TextModel (10.6), over the Messages API. W1-SUPA. Not the voice engine. It runs on the platform's
// own key and holds no organization credential, so it ignores any binding (`vendor: null`; Q17).

import { Secret, type TextModel, type TextRequest, VendorError } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { env } from './env.ts';
import {
  type Classify,
  type ErrorAnswer,
  type Fetch,
  field,
  requestJson,
  withoutTrailingSlashes,
  wordsOf,
} from './http.ts';
import { ANTHROPIC_DEFAULT_TEXT_MODEL } from './model.ts';

export { env } from './env.ts';
export type { Fetch } from './http.ts';
export { ANTHROPIC_DEFAULT_TEXT_MODEL } from './model.ts';

/** The adapter's ID, as `vendor_bindings` names it. */
export const ANTHROPIC_TEXT_MODEL_ID = 'anthropic';

/** The API version every request names (API reference, "Versions"). */
export const ANTHROPIC_API_VERSION = '2023-06-01';

/**
 * What the adapter adds to the system prompt, as a block of its own, when a request asks for `json`:
 * the Messages API has no JSON mode without a schema (QUESTIONS.md Q4).
 */
export const ANTHROPIC_JSON_INSTRUCTION = 'Answer with one JSON object and nothing else: no prose, no code fence.';

const DEFAULT_CHECK_TIMEOUT_MS = 10_000;
const TEMPERATURE_REFUSED = 'temperature refused';

export interface AnthropicTextModelSettings {
  /** The platform's key (`ANTHROPIC_API_KEY`); without it every call fails as `auth`. */
  apiKey?: Secret | undefined;
  /** `ANTHROPIC_TEXT_MODEL`. Default `claude-haiku-5-5` (QUESTIONS.md Q3). */
  model?: string;
  /** Default `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds `check` waits for its answer. Default 10,000. A completion waits its request's `timeoutMs`. */
  checkTimeoutMs?: number;
  /** Where each completion's purpose, model and token counts are logged (never the prompt or the reply). */
  logger?: Logger;
}

/** The settings in the environment (src/env.ts). */
export function anthropicSettingsFromEnv(
  source?: Readonly<Record<string, string | undefined>>,
): Pick<AnthropicTextModelSettings, 'apiKey' | 'model'> {
  const values = env.read(source);
  return {
    apiKey: values.ANTHROPIC_API_KEY === undefined ? undefined : new Secret(values.ANTHROPIC_API_KEY),
    model: values.ANTHROPIC_TEXT_MODEL,
  };
}

/**
 * Reads Anthropic's error body (API reference, "Errors"): `billing_error`, or any 4xx that speaks of a
 * credit balance, billing or a spent quota, such as the 400 `invalid_request_error` for a credit
 * balance too low, is `quota` whatever the status; a plain `rate_limit_error` stays `rate_limited`
 * (Q6, Q194; QUESTIONS.md Q5).
 */
const classify: Classify = ({ status, body }) => {
  const type = field(field(body, 'error'), 'type');
  if (type === 'billing_error') return 'quota';
  if (
    status >= 400 &&
    status < 500 &&
    /credit balance|plans & billing|billing|purchase credits|quota/.test(wordsOf(body))
  ) {
    return 'quota';
  }
  if (type === 'overloaded_error') return 'unavailable';
  return null;
};

/** Notes a 400 that refuses `temperature`, as newer models answer it (QUESTIONS.md Q6). */
const note = ({ status, body }: ErrorAnswer): string | null => {
  if (status !== 400) return null;
  const message = field(field(body, 'error'), 'message');
  return typeof message === 'string' && /\btemperature\b/i.test(message) ? TEMPERATURE_REFUSED : null;
};

function refusesTemperature(error: unknown): boolean {
  return error instanceof VendorError && error.status === 400 && error.message.endsWith(`[${TEMPERATURE_REFUSED}]`);
}

export class AnthropicTextModel implements TextModel {
  readonly id = ANTHROPIC_TEXT_MODEL_ID;
  readonly vendor = null;
  readonly model: string;
  readonly #settings: AnthropicTextModelSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;
  /** False once the model refused `temperature` (QUESTIONS.md Q6). */
  #sendsTemperature = true;

  constructor(settings: AnthropicTextModelSettings) {
    this.#settings = settings;
    this.model = settings.model ?? ANTHROPIC_DEFAULT_TEXT_MODEL;
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? 'https://api.anthropic.com');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  async complete(request: TextRequest): Promise<string> {
    const started = Date.now();
    let body: unknown;
    try {
      body = await this.#complete(request, this.#sendsTemperature);
    } catch (error) {
      if (request.temperature === undefined || !this.#sendsTemperature || !refusesTemperature(error)) throw error;
      // The model takes no sampling setting: send without it, now and from now on (QUESTIONS.md Q6).
      this.#sendsTemperature = false;
      this.#settings.logger?.warn('llm model refused temperature; sending without it', {
        adapter: this.id,
        model: this.model,
      });
      body = await this.#complete(request, false);
    }
    const text = replyText(body);
    if (text === null) {
      throw new VendorError({
        kind: 'unavailable',
        adapter: this.id,
        message: `${this.id}: the answer held no content`,
      });
    }
    const usage = field(body, 'usage');
    this.#settings.logger?.info('llm completion', {
      adapter: this.id,
      purpose: request.purpose,
      model: this.model,
      paid_by: 'platform',
      input_tokens: field(usage, 'input_tokens'),
      output_tokens: field(usage, 'output_tokens'),
      stop_reason: field(body, 'stop_reason'),
      latency_ms: Date.now() - started,
    });
    return request.format === 'json' ? withoutCodeFence(text) : text;
  }

  /** Reads the model, which asks it nothing (13.4; Q13). */
  async check(): Promise<void> {
    await this.#request({
      method: 'GET',
      path: `/v1/models/${encodeURIComponent(this.model)}`,
      timeoutMs: this.#settings.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    });
  }

  #complete(request: TextRequest, withTemperature: boolean): Promise<unknown> {
    const system = [
      ...(request.system === undefined ? [] : [{ type: 'text', text: request.system }]),
      ...(request.format === 'json' ? [{ type: 'text', text: ANTHROPIC_JSON_INSTRUCTION }] : []),
    ];
    return this.#request({
      method: 'POST',
      path: '/v1/messages',
      timeoutMs: request.timeoutMs,
      body: {
        model: this.model,
        max_tokens: request.maxOutputTokens,
        ...(system.length === 0 ? {} : { system }),
        messages: [{ role: 'user', content: request.prompt }],
        ...(withTemperature && request.temperature !== undefined ? { temperature: request.temperature } : {}),
      },
    });
  }

  #request(request: { method: 'GET' | 'POST'; path: string; timeoutMs: number; body?: unknown }): Promise<unknown> {
    const key = this.#settings.apiKey;
    if (key === undefined) {
      return Promise.reject(
        new VendorError({ kind: 'auth', adapter: this.id, message: `${this.id}: ANTHROPIC_API_KEY is not set` }),
      );
    }
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: request.timeoutMs,
      method: request.method,
      url: `${this.#baseUrl}${request.path}`,
      headers: { 'x-api-key': key.reveal(), 'anthropic-version': ANTHROPIC_API_VERSION },
      body: request.body,
      classify,
      note,
    });
  }
}

/** The text blocks of a message, joined; null when the answer has no content list. */
function replyText(body: unknown): string | null {
  const content = field(body, 'content');
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const text = field(block, 'text');
    if (field(block, 'type') === 'text' && typeof text === 'string') parts.push(text);
  }
  return parts.join('');
}

/** A JSON reply wrapped in one Markdown code fence, unwrapped; anything else as it is (QUESTIONS.md Q4). */
function withoutCodeFence(text: string): string {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  return match?.[1] ?? text;
}

/**
 * The Anthropic text model, registered as `anthropic` (`AdapterFactory`, packages/jobs). It ignores
 * the binding: Anthropic holds no organization credentials (Q17). One instance serves every binding.
 */
export function createAnthropicTextModel(settings: AnthropicTextModelSettings = anthropicSettingsFromEnv()): TextModel {
  return new AnthropicTextModel(settings);
}
