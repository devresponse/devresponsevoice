// LLM jobs, such as call summaries (7.1): OpenAI live, Anthropic the fallback, switched
// automatically from day one. Adapters: W1-SUPA. Not the voice engine.

import type { Vendor } from './credentials.ts';

export interface TextRequest {
  /** What the job is for, for logs and costs, such as `call.summary`. */
  purpose: string;
  system?: string;
  prompt: string;
  maxOutputTokens: number;
  /** 0 for repeatable output. */
  temperature?: number;
  /** `json` asks for one JSON object; the caller still validates it. */
  format?: 'text' | 'json';
  timeoutMs: number;
}

export interface TextModel {
  readonly id: string;
  /**
   * The vendor whose credentials it uses: `openai` for the OpenAI adapter, which runs an
   * organization's jobs on the organization's own key when bound to it (CredentialBinding; 1, 7.5
   * "every call and job"; QUESTIONS.md Q17); null where the vendor holds no organization credentials
   * (Anthropic).
   */
  readonly vendor: Vendor | null;
  complete(request: TextRequest): Promise<string>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
