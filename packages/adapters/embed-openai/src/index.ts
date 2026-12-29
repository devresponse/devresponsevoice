// OpenAI `text-embedding-3-small` at 1024 dimensions, the live embedder (7.1), as an Embedder (10.6).
// W1-SUPB.
//
// Whose key (7.5; Q4, Q17): it reads no key from the environment. It is given a CredentialResolver and
// a binding, as the adapter lookup makes it: bound to `{ orgId }`, it asks `credentialFor(orgId,
// 'openai')` at every request, so a key the organization saves applies from the next request; bound
// to `{ credential }`, it uses exactly that one; unbound, the operator's default, `byId('env:openai')`.

import {
  batches,
  type Classify,
  type Fetch,
  field,
  requestJson,
  unitVector,
  wordsOf,
} from '@devresponse/voice-adapter-embed-http';
import {
  type CredentialBinding,
  type CredentialResolver,
  EMBEDDING_DIMENSIONS,
  type Embedder,
  type EmbedOptions,
  type OpenAiCredential,
  VendorError,
} from '@devresponse/voice-contracts';

export type { Fetch } from '@devresponse/voice-adapter-embed-http';

export const OPENAI_EMBEDDING_MODEL = 'text-embedding-3-small';
/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const OPENAI_EMBEDDER_ID = 'openai';

/**
 * OpenAI's limits per request (API reference, "Create embeddings"): 2,048 inputs and 300,000 tokens
 * in all. Characters stand in for tokens: 250,000 characters stay under 300,000 tokens unless a text
 * averages more than 1.2 tokens a character (QUESTIONS.md Q5).
 */
const MAX_INPUTS = 2048;
const MAX_CHARS = 250_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Error codes and types that mean the account can't be used, whatever the status: an exhausted quota,
 * a billing limit, an inactive account (Q6, Q194).
 */
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'billing_not_active',
  'access_terminated',
]);

export interface OpenAiEmbedderSettings {
  /** W1-CRED's resolver; `credentialFor` and `byId` are all it uses. */
  credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'>;
  /** Whose key its requests use (CredentialBinding; Q4). Default: the operator's. */
  bind?: CredentialBinding | undefined;
  /** Default `https://api.openai.com/v1`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 30,000. */
  timeoutMs?: number;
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

export class OpenAiEmbedder implements Embedder {
  readonly id = OPENAI_EMBEDDER_ID;
  readonly vendor = 'openai' as const;
  readonly fingerprint = `openai:${OPENAI_EMBEDDING_MODEL}:${EMBEDDING_DIMENSIONS}`;
  readonly #settings: OpenAiEmbedderSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;

  constructor(settings: OpenAiEmbedderSettings) {
    this.#settings = settings;
    this.#baseUrl = (settings.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  /** Inputs are embedded alike whatever `inputType` says: the model doesn't tell them apart (Q10). */
  async embed(texts: string[], _options?: EmbedOptions): Promise<number[][]> {
    const vectors: number[][] = [];
    for (const batch of batches(texts, MAX_INPUTS, MAX_CHARS)) {
      const credential = await this.#credential();
      const body = await this.#request('POST', '/embeddings', credential, {
        model: OPENAI_EMBEDDING_MODEL,
        input: batch,
        dimensions: EMBEDDING_DIMENSIONS,
        encoding_format: 'float',
      });
      vectors.push(...this.#vectors(body, batch.length));
    }
    return vectors;
  }

  /** Reads the model, which embeds nothing (13.4; Q13), with the bound credential. */
  async check(): Promise<void> {
    const credential = await this.#credential();
    await this.#request('GET', `/models/${OPENAI_EMBEDDING_MODEL}`, credential);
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
        message: `${this.id}: the operator's default OpenAI key is not set`,
      });
    }
    return fallback;
  }

  #request(method: 'GET' | 'POST', path: string, credential: OpenAiCredential, body?: unknown): Promise<unknown> {
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method,
      url: `${this.#baseUrl}${path}`,
      headers: { authorization: `Bearer ${credential.apiKey.reveal()}` },
      body,
      classify,
    });
  }

  /** The vectors of one answer, put back in the order of the inputs by their `index`. */
  #vectors(body: unknown, count: number): number[][] {
    const data = field(body, 'data');
    const vectors = new Array<number[] | undefined>(count).fill(undefined);
    if (Array.isArray(data)) {
      for (const item of data) {
        const index = field(item, 'index');
        if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < count) {
          vectors[index] = unitVector(field(item, 'embedding'), this.id);
        }
      }
    }
    if (vectors.some((vector) => vector === undefined)) {
      throw new VendorError({
        kind: 'unavailable',
        adapter: this.id,
        message: `${this.id}: the answer did not hold one vector per input`,
      });
    }
    return vectors as number[][];
  }
}

/** The OpenAI embedder for one binding (CredentialBinding; Q4). */
export function createOpenAiEmbedder(settings: OpenAiEmbedderSettings): Embedder {
  return new OpenAiEmbedder(settings);
}

/**
 * The factory the adapter lookup registers as `openai` (`AdapterFactory`, packages/jobs): it makes the
 * embedder for each binding, over the same resolver and settings.
 */
export function openAiEmbedderFactory(
  settings: Omit<OpenAiEmbedderSettings, 'bind'>,
): (bind: CredentialBinding | undefined) => Embedder {
  return (bind) => new OpenAiEmbedder({ ...settings, bind });
}
