// Voyage AI `voyage-3.5` at 1024 dimensions, an embeddings fallback (7.1), as an Embedder (10.6).
// W1-SUPB. It runs on the platform's own key and holds no organization credential, so it ignores any
// binding (`vendor: null`; Q17).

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

export const VOYAGE_EMBEDDING_MODEL = 'voyage-3.5';
/** The adapter's ID, as `ops.vendor_bindings` names it. */
export const VOYAGE_EMBEDDER_ID = 'voyage';

/**
 * Voyage's limits per request (API reference, "Text embeddings"): 1,000 texts and, for voyage-3.5,
 * 320,000 tokens. Characters stand in for tokens, as for OpenAI (QUESTIONS.md Q5).
 */
const MAX_TEXTS = 1000;
const MAX_CHARS = 250_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Q84: Voyage's own document and query types; a call that names neither is a document (QUESTIONS.md Q6). */
const INPUT_TYPES = { document: 'document', query: 'query' } as const;

export interface VoyageEmbedderSettings {
  /** The platform's key (`VOYAGE_API_KEY`); without it every call fails as `auth`. */
  apiKey?: Secret | undefined;
  /** Default `https://api.voyageai.com`. */
  baseUrl?: string;
  /** Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds to wait for each request's answer. Default 30,000. */
  timeoutMs?: number;
}

/** The settings in the environment (`VOYAGE_API_KEY`, src/env.ts). */
export function voyageSettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): VoyageEmbedderSettings {
  const key = env.read(source).VOYAGE_API_KEY;
  return { apiKey: key === undefined ? undefined : new Secret(key) };
}

/**
 * Voyage's errors reference names no status for an account that can't pay, so the body decides: one
 * that speaks of a payment method, billing, credit or quota is `quota`, whatever the status (Q194;
 * QUESTIONS.md Q3).
 */
const classify: Classify = ({ status, body }) => {
  if (status === 402) return 'quota';
  if (
    status >= 400 &&
    status < 500 &&
    /payment method|billing|insufficient (credit|balance|funds)|quota/.test(wordsOf(body))
  ) {
    return 'quota';
  }
  return null;
};

export class VoyageEmbedder implements Embedder {
  readonly id = VOYAGE_EMBEDDER_ID;
  readonly vendor = null;
  readonly fingerprint = `voyage:${VOYAGE_EMBEDDING_MODEL}:${EMBEDDING_DIMENSIONS}`;
  readonly #settings: VoyageEmbedderSettings;
  readonly #baseUrl: string;
  readonly #fetch: Fetch;

  constructor(settings: VoyageEmbedderSettings) {
    this.#settings = settings;
    this.#baseUrl = (settings.baseUrl ?? 'https://api.voyageai.com').replace(/\/$/, '');
    this.#fetch = settings.fetch ?? ((request) => fetch(request));
  }

  async embed(texts: string[], options: EmbedOptions = {}): Promise<number[][]> {
    const inputType = INPUT_TYPES[options.inputType ?? 'document'];
    const vectors: number[][] = [];
    for (const batch of batches(texts, MAX_TEXTS, MAX_CHARS)) {
      const body = await this.#request('POST', '/v1/embeddings', {
        model: VOYAGE_EMBEDDING_MODEL,
        input: batch,
        input_type: inputType,
        output_dimension: EMBEDDING_DIMENSIONS,
        output_dtype: 'float',
        // Refuse an overlong text, as OpenAI does, rather than embed its start alone (QUESTIONS.md Q8).
        truncation: false,
      });
      vectors.push(...this.#vectors(body, batch.length));
    }
    return vectors;
  }

  /**
   * Lists the account's batch files, which embeds nothing (13.4; Q13). Voyage has no model endpoint
   * to read, so this is the cheapest read-only call that checks the key (QUESTIONS.md Q7).
   */
  async check(): Promise<void> {
    await this.#request('GET', '/v1/files');
  }

  #request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const key = this.#settings.apiKey;
    if (key === undefined) {
      return Promise.reject(
        new VendorError({ kind: 'auth', adapter: this.id, message: `${this.id}: VOYAGE_API_KEY is not set` }),
      );
    }
    return requestJson({
      adapter: this.id,
      fetch: this.#fetch,
      timeoutMs: this.#settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method,
      url: `${this.#baseUrl}${path}`,
      headers: { authorization: `Bearer ${key.reveal()}` },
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

/**
 * The Voyage embedder, registered as `voyage` (`AdapterFactory`, packages/jobs). It ignores the
 * binding: Voyage holds no organization credentials (Q17).
 */
export function createVoyageEmbedder(settings: VoyageEmbedderSettings = voyageSettingsFromEnv()): Embedder {
  return new VoyageEmbedder(settings);
}
