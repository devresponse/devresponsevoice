// Kysely types of W1-KNOW's own tables (migrations/; packages/db SCHEMA.md). Queries widen the
// organization handle with them: `orgDb<KnowledgeDatabase>(tx)`.

import type { Int8Identity, Timestamp, TimestampDefault, VoiceDatabase } from '@devresponse/voice-db';
import type { ColumnType, Generated } from 'kysely';

/** A jsonb column: read as `T`, written as JSON text. */
export type Json<T> = ColumnType<T, string, string>;

export type FactKind = 'hours' | 'closure' | 'service' | 'faq';

export interface OrgFactsTable {
  id: string;
  org_id: string;
  kind: FactKind;
  payload: Json<unknown>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface KbUnansweredQuestionsTable {
  id: string;
  org_id: string;
  call_id: string;
  question: string;
  created_at: TimestampDefault;
}

/** A jsonb column with a default. */
export type JsonDefault<T> = ColumnType<T, string | undefined, string>;

export type DocStatus = 'queued' | 'processing' | 'ready' | 'failed' | 'deleting';
export type DocStage = 'extracting' | 'chunking' | 'embedding' | 'indexing';

export interface KbDocsTable {
  id: string;
  org_id: string;
  upload_id: string;
  title: string | null;
  type: 'pdf' | 'docx' | 'txt' | 'md';
  file_prefix: string | null;
  status: Generated<DocStatus>;
  stage: DocStage | null;
  progress: number | null;
  attempts: Generated<number>;
  error: ColumnType<unknown | null, string | null | undefined, string | null>;
  warnings: JsonDefault<unknown[]>;
  page_count: number | null;
  ocr_page_count: number | null;
  chunk_count: number | null;
  purged_at: Timestamp | null;
  parse_kills: Generated<number>;
  progress_event_at: Timestamp | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export type ChunkKind = 'document' | 'faq' | 'service';

export interface KbChunksTable {
  id: string;
  org_id: string;
  kind: Generated<ChunkKind>;
  doc_id: string | null;
  fact_id: string | null;
  seq: number;
  text: string;
  language: 'en' | 'fr';
  /** Generated from `text` and `language`; never written. */
  tsv: ColumnType<string, never, never>;
  token_count: number;
  page: number | null;
  source: Generated<'text_layer' | 'ocr' | 'fact'>;
  ocr_confidence: number | null;
  created_at: TimestampDefault;
}

export interface KbVectorsTable {
  org_id: string;
  chunk_id: string;
  generation: number;
  fingerprint: string;
  /** pgvector text, such as `[0.1,0.2]`; null while the chunk is in the generation by keyword only. */
  embedding: string | null;
  created_at: TimestampDefault;
}

export interface KbIndexStateTable {
  org_id: string;
  adapter: string;
  generation: number;
  fingerprint: string;
  status: 'building' | 'active' | 'retired';
  chunk_count: Generated<number>;
  verified_at: Timestamp | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface KbIndexOutboxTable {
  id: Int8Identity;
  org_id: string;
  /** The external index the row is for; null on rows written before the column (QUESTIONS.md Q36). */
  adapter: string | null;
  generation: number;
  operation: 'upsert' | 'remove' | 'drop_space';
  chunk_id: string | null;
  doc_id: string | null;
  created_at: TimestampDefault;
  applied_at: Timestamp | null;
}

/** The last daily drift run each organization finished (the `storage_reconciler` switch; QUESTIONS.md Q41). */
export interface KbDriftStateTable {
  org_id: string;
  /** The `knowledge.drift` job's ID: the same across its retries. */
  run_id: string;
  finished_at: TimestampDefault;
}

export interface KnowledgeTables {
  org_facts: OrgFactsTable;
  kb_unanswered_questions: KbUnansweredQuestionsTable;
  kb_docs: KbDocsTable;
  kb_chunks: KbChunksTable;
  kb_vectors: KbVectorsTable;
  kb_index_state: KbIndexStateTable;
  kb_index_outbox: KbIndexOutboxTable;
  kb_drift_state: KbDriftStateTable;
}

export type KnowledgeDatabase = KnowledgeTables & VoiceDatabase;
