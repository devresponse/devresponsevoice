// Kysely types of W1-RUN's own table (migrations/; QUESTIONS.md Q1), and the handle that sees it
// beside F2's tables. F2's `call_state`, `call_commands`, `call_turns`, `usage` and `calls` are in
// `VoiceDatabase` (packages/db SCHEMA.md).

import type { OrgTransaction } from '@devresponse/voice-contracts';
import {
  orgDb,
  type PlatformTransaction,
  platformDb,
  type TimestampDefault,
  type VoiceDatabase,
} from '@devresponse/voice-db';
import type { ColumnType, Transaction } from 'kysely';

/** `call_engine_events`: call events an engine sent by webhook, until the runner has fed them (Q260). */
export interface CallEngineEventsTable {
  org_id: string;
  call_id: string;
  /** The provider's event ID (10.1). */
  event_id: string;
  /** The order kept, across every call. */
  seq: ColumnType<string, never, never>;
  /** A VoiceEvent, as VoiceEventSchema parses it. */
  event: ColumnType<unknown, string, string>;
  created_at: TimestampDefault;
}

export interface RunnerTables {
  call_engine_events: CallEngineEventsTable;
}

export type RunnerDatabase = RunnerTables & VoiceDatabase;

/** The organization's handle, with this package's table. */
export function runnerOrgDb(tx: OrgTransaction): Transaction<RunnerDatabase> {
  return orgDb<RunnerDatabase>(tx);
}

/** The platform's handle, with this package's table. */
export function runnerPlatformDb(tx: PlatformTransaction): Transaction<RunnerDatabase> {
  return platformDb<RunnerDatabase>(tx);
}
