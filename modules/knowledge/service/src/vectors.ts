// Vectors as the embedders answer them and as pgvector stores them (8 `knowledge.vectors`).

import { EMBEDDING_DIMENSIONS } from '@devresponse/voice-contracts';

/** A vector the embedder may answer: EMBEDDING_DIMENSIONS finite numbers. */
export function isVector(vector: unknown): vector is number[] {
  return (
    Array.isArray(vector) &&
    vector.length === EMBEDDING_DIMENSIONS &&
    vector.every((x) => typeof x === 'number' && Number.isFinite(x))
  );
}

/** pgvector's text form. */
export function vectorText(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}
