// Cohere `embed-v4.0` at 1024 dimensions, an embeddings fallback (7.1), as an Embedder (10.6). W1-SUPB.
// It runs on the platform's own key and holds no organization credential, so it ignores any binding
// (`vendor: null`; Q17).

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
  EMBEDDING_DIMENSIONS,
  type Embedder,
  type EmbedOptions,
  Secret,
  VendorError,
} from '@devresponse/voice-contracts';
import { env } from './env.ts';

export type { Fetch } from '@devresponse/voice-adapter-embed-http';
export { env } from './env.ts';

export const COHERE_EMBEDDING_MODEL = 'embed-v4.0';
/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const COHERE_EMBEDDER_ID = 'cohere';

/**
 * Cohere's limit per request (API reference, "Embed"): 96 texts. It gives no total; 250,000
 * characters a request keeps each one modest (QUESTIONS.md Q5).
 */
const MAX_TEXTS = 96;
const MAX_CHARS = 250_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Q84: documents and queries are embedded as Cohere's search types; a call that names neither is a document (QUESTIONS.md Q6). */
const INPUT_TYPES = { document: 'search_document', query: 'search_query' } as const;

export interface CohereEmbedderSettings {
  /** The platform's key (`COHERE_API_KEY`); without it every call fails as `auth`. */
  apiKey?: Secret | undefined;
  /** Default `https://api.cohere.com`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 30,000. */
  timeoutMs?: number;
}

/** The settings in the environment (`COHERE_API_KEY`, src/env.ts). */
export function cohereSettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): CohereEmbedderSettings {
  const key = env.read(source).COHERE_API_KEY;
  return { apiKey: key === undefined ? undefined : new Secret(key) };
}

/**
 * Cohere answers a billing limit with 402 (errors reference), which the status already reads as
 * `quota`; a 429 that speaks of a monthly limit or billing is `quota` too (Q194).
 */
const classify: Classify = ({ status, body }) => {
  if (status === 402) return 'quota';
  if (status === 429 && /month|billing|payment method|credit/.test(wordsOf(body))) return 'quota';
  return null;
};

export class CohereEmbedder implements Embedder {
  readonly id = COHERE_EMBEDDER_ID;
  readonly vendor = null;
  readonly fingerprint = `cohere:${COHERE_EMBEDDING_MODEL}:${EMBEDDING_DIMENSIONS}`;
  readonly #settings: CohereEmbedderSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;

  constructor(settings: CohereEmbedderSettings) {
    this.#settings = settings;
    this.#baseUrl = (settings.baseUrl ?? 'https://api.cohere.com').replace(/\/$/, '');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  async embed(texts: string[], options: EmbedOptions = {}): Promise<number[][]> {
    const inputType = INPUT_TYPES[options.inputType ?? 'document'];
    const vectors: number[][] = [];
    for (const batch of batches(texts, MAX_TEXTS, MAX_CHARS)) {
      const body = await this.#request('POST', '/v2/embed', {
        model: COHERE_EMBEDDING_MODEL,
        texts: batch,
        input_type: inputType,
        embedding_types: ['float'],
        output_dimension: EMBEDDING_DIMENSIONS,
        // Refuse an overlong text, as OpenAI does, rather than embed its start alone (QUESTIONS.md Q8).
        truncate: 'NONE',
      });
      const floats = field(field(body, 'embeddings'), 'float');
      if (!Array.isArray(floats) || floats.length !== batch.length) {
        throw new VendorError({
          kind: 'unavailable',
          adapter: this.id,
          message: `${this.id}: the answer did not hold one vector per text`,
        });
      }
      vectors.push(...floats.map((vector) => unitVector(vector, this.id)));
    }
    return vectors;
  }

  /** Reads the model, which embeds nothing (13.4; Q13). */
  async check(): Promise<void> {
    await this.#request('GET', `/v1/models/${COHERE_EMBEDDING_MODEL}`);
  }

  #request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const key = this.#settings.apiKey;
    if (key === undefined) {
      return Promise.reject(
        new VendorError({ kind: 'auth', adapter: this.id, message: `${this.id}: COHERE_API_KEY is not set` }),
      );
    }
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method,
      url: `${this.#baseUrl}${path}`,
      headers: { authorization: `Bearer ${key.reveal()}`, 'x-client-name': 'devresponse-voice' },
      body,
      classify,
    });
  }
}

/**
 * The Cohere embedder, registered as `cohere` (`AdapterFactory`, packages/jobs). It ignores the
 * binding: Cohere holds no organization credentials (Q17).
 */
export function createCohereEmbedder(settings: CohereEmbedderSettings = cohereSettingsFromEnv()): Embedder {
  return new CohereEmbedder(settings);
}
