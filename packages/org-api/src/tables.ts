// Kysely types of W1-API's own table (migrations/20261209100000_org-api_copies.sql). Queries widen the
// platform handle with it: `platformDb<OrgApiDatabase>(tx)`.

import type { VoiceDatabase } from '@devresponse/voice-db';
import type { ColumnType } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type TimestampDefault = ColumnType<Date, Date | string | undefined, Date | string>;

export interface OrgApiCopiesTable {
  id: string;
  role: 'edge' | 'runner' | 'parser' | 'chat';
  runtime: 'bun' | 'node';
  version: string;
  started_at: Timestamp;
  last_seen_at: Timestamp;
  created_at: TimestampDefault;
  updated_at: TimestampDefault;
}

export interface OrgApiTables {
  org_api_copies: OrgApiCopiesTable;
}

export type OrgApiDatabase = OrgApiTables & VoiceDatabase;
