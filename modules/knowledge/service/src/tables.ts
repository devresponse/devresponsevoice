// Kysely types of the knowledge module's own tables (db/migrations/20261229000700_knowledge_baseline.sql),
// narrower than the generated ones (packages/db src/schema/knowledge.ts): each status a union, each
// jsonb column read as its shape. Queries run as the knowledge module (src/db.ts) on
// `KnowledgeDatabase`, which is every table of the database with these in place of the generated
// knowledge tables; the code reads `core.*` too, and touches no other module's tables.

import type { ModuleTables } from '@devresponse/voice-db';
import type { ColumnType, Generated, GeneratedAlways } from 'kysely';

/** A jsonb column: read as `T`, written as JSON text. */
export type Json<T> = ColumnType<T, string, string>;

/** A jsonb column with a default. */
export type JsonDefault<T> = ColumnType<T, string | undefined, string>;

/** A timestamptz column with a default. */
export type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;

/** A nullable timestamptz column. */
export type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

/** The kinds of fact this code reads and writes (the table also allows `policy` and `other`). */
export type FactKind = 'hours' | 'closure' | 'service' | 'faq';

export interface FactsTable {
  id: string;
  org_id: string;
  kind: FactKind;
  payload: Json<unknown>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface UnansweredQuestionsTable {
  id: string;
  org_id: string;
  /** The conversation the question came from: `calls` and the call's ID. */
  source_module: string;
  source_id: string;
  question: string;
  answered_at: NullableTimestamp;
  created_at: TimestampDefault;
}

export type DocStatus = 'queued' | 'processing' | 'ready' | 'failed' | 'deleting';
export type DocStage = 'extracting' | 'chunking' | 'embedding' | 'indexing';

export interface DocsTable {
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
  purged_at: NullableTimestamp;
  parse_kills: Generated<number>;
  progress_event_at: NullableTimestamp;
  /** Bumped by trigger on every update; knowledge.doc.updated.v1 carries it. bigint, so a string. */
  version: ColumnType<string, never, never>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export type ChunkKind = 'document' | 'faq' | 'service';

export interface ChunksTable {
  id: string;
  org_id: string;
  kind: Generated<ChunkKind>;
  doc_id: string | null;
  fact_id: string | null;
  seq: number;
  text: string;
  language: 'en' | 'fr';
  /** Generated from `text` and `language`; never written. */
  tsv: GeneratedAlways<string>;
  token_count: number;
  page: number | null;
  source: Generated<'text_layer' | 'ocr' | 'fact'>;
  ocr_confidence: number | null;
  created_at: TimestampDefault;
}

export interface VectorsTable {
  org_id: string;
  chunk_id: string;
  generation: number;
  fingerprint: string;
  /** pgvector text, such as `[0.1,0.2]`; null while the chunk is in the generation by keyword only. */
  embedding: string | null;
  created_at: TimestampDefault;
}

export interface IndexStateTable {
  org_id: string;
  adapter: string;
  generation: number;
  fingerprint: string;
  status: 'building' | 'active' | 'retired';
  chunk_count: Generated<number>;
  verified_at: NullableTimestamp;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

/**
 * What an index queue row asks of its external space: `upsert` a chunk, `delete` a chunk, `delete_doc`
 * a document's (or a FAQ's or service's) chunks, or `drop_space`.
 */
export type IndexOperation = 'upsert' | 'delete' | 'delete_doc' | 'drop_space';

export interface IndexQueueTable {
  /** bigint identity, so a string. */
  id: GeneratedAlways<string>;
  org_id: string;
  /** The external index the row is for. */
  adapter: string;
  generation: number;
  operation: IndexOperation;
  chunk_id: ColumnType<string | null, string | null | undefined, string | null>;
  doc_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: TimestampDefault;
  applied_at: NullableTimestamp;
}

/** The last daily drift run each organization finished (the `storage_reconciler` switch; QUESTIONS.md Q41). */
export interface DriftStateTable {
  org_id: string;
  /** The `knowledge.drift` job's ID: the same across its retries. */
  run_id: string;
  finished_at: TimestampDefault;
}

export interface KnowledgeTables {
  'knowledge.facts': FactsTable;
  'knowledge.unanswered_questions': UnansweredQuestionsTable;
  'knowledge.docs': DocsTable;
  'knowledge.chunks': ChunksTable;
  'knowledge.vectors': VectorsTable;
  'knowledge.index_state': IndexStateTable;
  'knowledge.index_queue': IndexQueueTable;
  'knowledge.drift_state': DriftStateTable;
}

/** Every table, with the knowledge module's own typed as above. */
export type KnowledgeDatabase = Omit<ModuleTables<'knowledge'>, keyof KnowledgeTables> & KnowledgeTables;
