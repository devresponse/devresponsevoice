// @devresponse/voice-knowledge (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): facts and knowledge. The
// integrator wires `createKnowledgeService` as the `knowledge` domain service (contracts ToolServices);
// README.md shows the wiring.

export { CHUNK_MAX_TOKENS, chunkPages } from './chunking.ts';
export { DELETION_BATCH, deletionRecord } from './deletion.ts';
export { DRIFT_BATCH, orgFilesPrefix, STUCK_DOCUMENT_MS } from './drift.ts';
export * from './facts.ts';
export * from './hours.ts';
export {
  DELETION_RECHECK_AFTER_MS,
  deleteDocumentJob,
  driftJob,
  driftOrgJob,
  embedFactJob,
  LONGEST_PROCESSING_MS,
  ORPHAN_AFTER_MS,
  ocrDocumentJob,
  processDocumentJob,
  recheckDeletionJob,
  sweepDeletionsJob,
} from './jobs.ts';
export { DOCUMENT_PARSE_LIMITS, MAX_CHUNKS_PER_DOCUMENT } from './processing.ts';
export { createKnowledgePurge, PgKnowledgePurge } from './purge.ts';
export { QUERY_EMBEDDING_CACHE_MAX, QUERY_EMBEDDING_WAIT_MS } from './search.ts';
export * from './service.ts';
export type { KnowledgeDatabase, KnowledgeTables } from './tables.ts';
