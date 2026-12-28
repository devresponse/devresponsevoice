// Kysely types of W2-TASK's own table (migrations/; packages/db SCHEMA.md `call_tasks`, plus the two
// columns of QUESTIONS.md Q1). Code widens the handle with them: `orgDb<TaskTables & VoiceDatabase>(tx)`.

import type { ColumnType } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;
type Defaulted<T> = ColumnType<T, T | undefined, T>;
type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;

export interface CallTasksTable {
  id: string;
  org_id: string;
  contact_id: string;
  phone: string;
  /** contracts OutboundPurposeSchema. */
  purpose: string;
  goal: string;
  /** contracts CallTaskSubject; written as JSON text, read back as the object. */
  subject_ref: ColumnType<unknown, string | null | undefined, string | null>;
  campaign_id: Nullable<string>;
  not_before: Timestamp;
  not_after: NullableTimestamp;
  allow_transfer: Defaulted<boolean>;
  /** contracts CallTaskStatusSchema. */
  status: string;
  attempts: Defaulted<number>;
  route_failures: Defaulted<number>;
  next_attempt_at: NullableTimestamp;
  last_attempt_at: NullableTimestamp;
  last_attempt_outcome: Nullable<string>;
  last_reason: Nullable<string>;
  last_call_id: Nullable<string>;
  agent_outcome: Nullable<string>;
  note: Nullable<string>;
  outcome: Nullable<string>;
  /** When the attempt in progress was claimed (QUESTIONS.md Q1); null when none is. */
  claimed_at: NullableTimestamp;
  /** The call that set `agent_outcome` (QUESTIONS.md Q1); null when none did. */
  agent_call_id: Nullable<string>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface TaskTables {
  call_tasks: CallTasksTable;
}
