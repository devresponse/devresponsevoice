// OpenAI, the live model of LLM jobs such as call summaries and translations (7.1), as a TextModel
// (10.6), over the Responses API. W1-SUPA. Not the voice engine.
//
// Whose key (7.5; contracts Q4, Q17): it reads no key from the environment. It is given a
// CredentialResolver and a binding, as the adapter lookup makes it: bound to `{ orgId }`, it asks
// `credentialFor(orgId, 'openai')` at every request, so a key the organization saves applies from the
// next job; bound to `{ credential }`, it uses exactly that one; unbound, the operator's default,
// `byId('env:openai')`. Each request carries the credential's key and its project.

import {
  type CredentialBinding,
  type CredentialResolver,
  type OpenAiCredential,
  type TextModel,
  type TextRequest,
  VendorError,
} from '@devresponse/voice-contracts';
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
import { OPENAI_DEFAULT_TEXT_MODEL } from './model.ts';

export { env } from './env.ts';
export type { Fetch } from './http.ts';
export { OPENAI_DEFAULT_TEXT_MODEL } from './model.ts';

/** The adapter's ID, as `vendor_bindings` names it. */
export const OPENAI_TEXT_MODEL_ID = 'openai';

/** What the adapter adds when a request asks for `json` (QUESTIONS.md Q4): the json_object mode needs the word. */
export const OPENAI_JSON_INSTRUCTION = 'Answer with one JSON object and nothing else.';

const DEFAULT_CHECK_TIMEOUT_MS = 10_000;

/**
 * Error codes and types that mean the account can't be used, whatever the status: an exhausted quota,
 * a billing limit, an inactive or terminated account (Q6, Q194).
 */
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'access_terminated',
  'account_deactivated',
]);

export type OpenAiReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'omit';

export interface OpenAiTextModelSettings {
  /** W1-CRED's resolver; `credentialFor` and `byId` are all it uses. */
  credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'>;
  /** Whose key its requests use (CredentialBinding; Q4). Default: the operator's. */
  bind?: CredentialBinding | undefined;
  /** `OPENAI_TEXT_MODEL`. Default `gpt-6-luna` (QUESTIONS.md Q2). */
  model?: string;
  /** `OPENAI_TEXT_REASONING_EFFORT`. Default `none`; `omit` sends no reasoning setting (QUESTIONS.md Q3). */
  reasoningEffort?: OpenAiReasoningEffort;
  /** Default `https://api.openai.com/v1`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds `check` waits for its answer. Default 10,000. A completion waits its request's `timeoutMs`. */
  checkTimeoutMs?: number;
  /** Where each completion's purpose, model and token counts are logged (never the prompt or the reply). */
  logger?: Logger;
}

/** The settings in the environment (src/env.ts), without the credentials. */
export function openAiTextSettingsFromEnv(
  source?: Readonly<Record<string, string | undefined>>,
): Pick<OpenAiTextModelSettings, 'model' | 'reasoningEffort'> {
  const values = env.read(source);
  return { model: values.OPENAI_TEXT_MODEL, reasoningEffort: values.OPENAI_TEXT_REASONING_EFFORT };
}

/** Reads OpenAI's error body: a quota code is `quota`, whatever the status (Q6, Q194). */
const classify: Classify = ({ status, body }) => {
  const error = field(body, 'error');
  const code = field(error, 'code');
  const type = field(error, 'type');
  if ((typeof code === 'string' && QUOTA_CODES.has(code)) || (typeof type === 'string' && QUOTA_CODES.has(type))) {
    return 'quota';
  }
  if (status === 429 && /exceeded your current quota|billing details/.test(wordsOf(body))) return 'quota';
  return null;
};

const TEMPERATURE_REFUSED = 'temperature refused';

/** Notes a 400 that refuses `temperature`, as reasoning models answer it (QUESTIONS.md Q3). */
const note = ({ status, body }: ErrorAnswer): string | null => {
  if (status !== 400) return null;
  const error = field(body, 'error');
  const param = field(error, 'param');
  const message = field(error, 'message');
  const named = param === 'temperature' || (typeof message === 'string' && /\btemperature\b/i.test(message));
  return named && /unsupported|not supported|deprecated|does not support/i.test(wordsOf(body))
    ? TEMPERATURE_REFUSED
    : null;
};

/** A 400 that says the model takes no `temperature` (QUESTIONS.md Q3). */
function refusesTemperature(error: unknown): boolean {
  return error instanceof VendorError && error.status === 400 && error.message.endsWith(`[${TEMPERATURE_REFUSED}]`);
}

/** What the instances one factory makes share: whether the model refused `temperature` (QUESTIONS.md Q3). */
interface Shared {
  sendsTemperature: boolean;
}

export class OpenAiTextModel implements TextModel {
  readonly id = OPENAI_TEXT_MODEL_ID;
  readonly vendor = 'openai' as const;
  readonly model: string;
  readonly #settings: OpenAiTextModelSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;
  readonly #shared: Shared;

  constructor(settings: OpenAiTextModelSettings, shared: Shared = { sendsTemperature: true }) {
    this.#settings = settings;
    this.model = settings.model ?? OPENAI_DEFAULT_TEXT_MODEL;
    this.#baseUrl = withoutTrailingSlashes(settings.baseUrl ?? 'https://api.openai.com/v1');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
    this.#shared = shared;
  }

  async complete(request: TextRequest): Promise<string> {
    const credential = await this.#credential();
    const started = Date.now();
    let body: unknown;
    try {
      body = await this.#complete(request, credential, this.#shared.sendsTemperature);
    } catch (error) {
      if (request.temperature === undefined || !this.#shared.sendsTemperature || !refusesTemperature(error))
        throw error;
      // The model takes no sampling setting: send without it, now and from now on (QUESTIONS.md Q3).
      this.#shared.sendsTemperature = false;
      this.#settings.logger?.warn('llm model refused temperature; sending without it', {
        adapter: this.id,
        model: this.model,
      });
      body = await this.#complete(request, credential, false);
    }
    const reply = replyText(body);
    if (reply === null) {
      throw new VendorError({
        kind: 'unavailable',
        adapter: this.id,
        message: `${this.id}: the answer held no text`,
      });
    }
    const usage = field(body, 'usage');
    this.#settings.logger?.info('llm completion', {
      adapter: this.id,
      purpose: request.purpose,
      model: this.model,
      paid_by: credential.source,
      input_tokens: field(usage, 'input_tokens'),
      output_tokens: field(usage, 'output_tokens'),
      status: field(body, 'status'),
      latency_ms: Date.now() - started,
    });
    return reply;
  }

  /** Reads the model, which asks it nothing (13.4; Q13), with the bound credential. */
  async check(): Promise<void> {
    const credential = await this.#credential();
    await requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
      method: 'GET',
      url: `${this.#baseUrl}/models/${encodeURIComponent(this.model)}`,
      headers: headersOf(credential),
      classify,
    });
  }

  #complete(request: TextRequest, credential: OpenAiCredential, withTemperature: boolean): Promise<unknown> {
    const effort = this.#settings.reasoningEffort ?? 'none';
    const json = request.format === 'json';
    const input = [
      ...(json ? [{ role: 'developer', content: OPENAI_JSON_INSTRUCTION }] : []),
      { role: 'user', content: request.prompt },
    ];
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: request.timeoutMs,
      method: 'POST',
      url: `${this.#baseUrl}/responses`,
      headers: headersOf(credential),
      note,
      body: {
        model: this.model,
        ...(request.system === undefined ? {} : { instructions: request.system }),
        input,
        max_output_tokens: request.maxOutputTokens,
        ...(withTemperature && request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(effort === 'omit' ? {} : { reasoning: { effort } }),
        ...(json ? { text: { format: { type: 'json_object' } } } : {}),
        // Callers' words stay out of OpenAI's stored responses (QUESTIONS.md Q5).
        store: false,
      },
      classify,
    });
  }

  /** The credential this request carries (7.5; Q4, Q17). */
  async #credential(): Promise<OpenAiCredential> {
    const { bind, credentials } = this.#settings;
    if (bind !== undefined && 'credential' in bind) {
      const credential = bind.credential;
      if (credential.vendor !== 'openai') {
        throw new VendorError({
          kind: 'invalid_request',
          adapter: this.id,
          message: `${this.id}: a ${credential.vendor} credential can't be used at openai`,
        });
      }
      return credential;
    }
    if (bind !== undefined) return credentials.credentialFor(bind.orgId, 'openai');
    const fallback = await credentials.byId('env:openai');
    if (fallback === null || fallback.vendor !== 'openai') {
      throw new VendorError({
        kind: 'auth',
        adapter: this.id,
        message: `${this.id}: the operator's default OpenAI key (OPENAI_API_KEY) is not set`,
      });
    }
    return fallback;
  }
}

function headersOf(credential: OpenAiCredential): Record<string, string> {
  return {
    authorization: `Bearer ${credential.apiKey.reveal()}`,
    ...(credential.projectId === '' ? {} : { 'openai-project': credential.projectId }),
  };
}

/** The text of a response's message items, joined; null when it has no message at all. */
function replyText(body: unknown): string | null {
  const output = field(body, 'output');
  if (!Array.isArray(output)) return null;
  const parts: string[] = [];
  let messages = 0;
  for (const item of output) {
    if (field(item, 'type') !== 'message') continue;
    messages += 1;
    const content = field(item, 'content');
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const text = field(part, 'text');
      if (field(part, 'type') === 'output_text' && typeof text === 'string') parts.push(text);
    }
  }
  return messages === 0 ? null : parts.join('');
}

/** The OpenAI text model for one binding (CredentialBinding; Q4). */
export function createOpenAiTextModel(settings: OpenAiTextModelSettings): TextModel {
  return new OpenAiTextModel(settings);
}

/**
 * The factory the adapter lookup registers as `openai` (`AdapterFactory`, packages/jobs): it makes the
 * text model for each binding, over the same resolver and settings. The model and reasoning effort
 * default to the environment's (src/env.ts).
 */
export function openAiTextModelFactory(
  settings: Omit<OpenAiTextModelSettings, 'bind'>,
): (bind: CredentialBinding | undefined) => TextModel {
  const resolved = { ...openAiTextSettingsFromEnv(), ...settings };
  const shared: Shared = { sendsTemperature: true };
  return (bind) => new OpenAiTextModel({ ...resolved, bind }, shared);
}
