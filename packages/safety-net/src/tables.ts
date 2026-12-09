// Kysely types of W1-SAFE's own tables (migrations/; packages/db SCHEMA.md `safety_net_voicemails`;
// QUESTIONS.md Q6).

import type { ColumnType } from 'kysely';

type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type Json<T> = ColumnType<T, string | undefined, string>;

export interface SafetyNetAccountsTable {
  credential_id: string;
  sync_service_sid: string | null;
  service_sid: string | null;
  environment_sid: string | null;
  function_sid: string | null;
  domain_name: string | null;
  url: string | null;
  function_hash: string | null;
  deployed_at: NullableTimestamp;
  map_item_hashes: Json<Record<string, string>>;
  map_checked_at: NullableTimestamp;
  map_rewritten_at: NullableTimestamp;
  calls_counted_through: ColumnType<string | null, number | null | undefined, number | null>;
  reported_through: ColumnType<string | null, number | null | undefined, number | null>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface SafetyNetVoicemailsTable {
  id: string;
  org_id: string;
  phone_number_id: string;
  from_number: string | null;
  carrier: string;
  carrier_call_id: string;
  recording_key: string | null;
  duration_seconds: number | null;
  received_at: ColumnType<Date, Date | string, Date | string>;
  message_id: string | null;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface SafetyNetTables {
  safety_net_accounts: SafetyNetAccountsTable;
  safety_net_voicemails: SafetyNetVoicemailsTable;
}
