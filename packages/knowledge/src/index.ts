// @devresponse/voice-knowledge (W1-KNOW; design 7.6, 7.7, 10.3, 10.4): facts and knowledge. The
// integrator wires `createKnowledgeService` as the `knowledge` domain service (contracts ToolServices)
// and `embeddingsSwitchEffect` as W1-FAIL's `embeddings` switch effect; README.md shows the wiring.

export { CHUNK_MAX_TOKENS, chunkPages } from './chunking.ts';
export { DELETION_BATCH, deletionRecord } from './deletion.ts';
export { DRIFT_BATCH, orgFilesPrefix, STUCK_DOCUMENT_MS } from './drift.ts';
export * from './facts.ts';
export * from './hours.ts';
export {
  DELETION_RECHECK_AFTER_MS,
  deadMansSwitchesJob,
  deleteDocumentJob,
  driftJob,
  driftOrgJob,
  type EmbeddingsSwitch,
  embeddingsSwitchEffect,
  embedFactJob,
  indexSweepJob,
  LONGEST_PROCESSING_MS,
  ORPHAN_AFTER_MS,
  ocrDocumentJob,
  processDocumentJob,
  REEMBED_AFTER_SWITCH_MS,
  recheckDeletionJob,
  reembedJob,
  reembedOrgJob,
  sweepDeletionsJob,
} from './jobs.ts';
export {
  coalesce,
  ID_SAMPLE,
  indexSyncJob,
  OUTBOX_BATCH,
  PRESENT_IDS_BATCH,
  type SearchIndexView,
  type SpacePlan,
  type SyncResult,
  UPSERT_BATCH,
} from './outbox.ts';
export { DOCUMENT_PARSE_LIMITS, MAX_CHUNKS_PER_DOCUMENT } from './processing.ts';
export { createKnowledgePurge, PgKnowledgePurge } from './purge.ts';
export { FILL_PASSES, REEMBED_BATCH, RETIRED_VECTORS_BATCH, type ReembedOutcome } from './reembed.ts';
export { QUERY_EMBEDDING_CACHE_MAX, QUERY_EMBEDDING_WAIT_MS } from './search.ts';
export * from './service.ts';
export { type DriftRun, measureWaits, type Waits } from './switches.ts';
export type { KnowledgeDatabase, KnowledgeTables } from './tables.ts';
