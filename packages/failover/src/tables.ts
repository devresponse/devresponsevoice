// Kysely types of W1-FAIL's own table (migrations/20261209012046_failover_breakers.sql). Queries widen
// the platform handle with it: `platformDb<FailoverDatabase>(tx)`.

import type { VoiceDatabase } from '@devresponse/voice-db';
import type { ColumnType } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;

export interface FailoverBreakersTable {
  breaker_key: string;
  account_kind: 'default' | 'org';
  dependency: string | null;
  adapter: string | null;
  credential_id: string | null;
  opened_at: Timestamp | null;
  /** A `vendor_health.id`: a bigint, which `pg` reads as a string. */
  counted_after_id: ColumnType<string, string | undefined, string>;
  failed_probes_in_a_row: ColumnType<number, number | undefined, number>;
  probes_in_flight: ColumnType<Date[], Date[] | undefined, Date[]>;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface FailoverTables {
  failover_breakers: FailoverBreakersTable;
}

export type FailoverDatabase = FailoverTables & VoiceDatabase;
