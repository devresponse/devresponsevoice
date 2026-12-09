// Kysely types of W1-KNOW's own tables (migrations/; packages/db SCHEMA.md). Queries widen the
// organization handle with them: `orgDb<KnowledgeDatabase>(tx)`.

import type { TimestampDefault, VoiceDatabase } from '@devresponse/voice-db';
import type { ColumnType } from 'kysely';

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

export interface KnowledgeTables {
  org_facts: OrgFactsTable;
  kb_unanswered_questions: KbUnansweredQuestionsTable;
}

export type KnowledgeDatabase = KnowledgeTables & VoiceDatabase;
