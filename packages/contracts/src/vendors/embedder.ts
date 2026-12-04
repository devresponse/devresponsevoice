// Embeddings at 1024 dimensions (7.1): OpenAI live; Cohere and Voyage as fallbacks. Adapters: W1-SUPB.
// A switch re-embeds into a new index generation (7.6), so vectors from two embedders are never compared.
// The dimension count is EMBEDDING_DIMENSIONS in constants.ts.

import type { Vendor } from './credentials.ts';

export interface EmbedOptions {
  /** Some models embed documents and queries differently; adapters that don't distinguish ignore it. */
  inputType?: 'document' | 'query';
}

export interface Embedder {
  readonly id: string;
  /**
   * The vendor whose credentials it uses: `openai` for the OpenAI adapter, which embeds an
   * organization's documents and queries on its own key when bound to it (CredentialBinding; 7.5;
   * QUESTIONS.md Q17); null for Cohere and Voyage. The account never changes `fingerprint`.
   */
  readonly vendor: Vendor | null;
  /** Names the model and its settings, such as `openai:text-embedding-3-small:1024`. An index space is tied to it (7.6). */
  readonly fingerprint: string;
  /** One vector of EMBEDDING_DIMENSIONS numbers per text, in the same order. */
  embed(texts: string[], options?: EmbedOptions): Promise<number[][]>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
