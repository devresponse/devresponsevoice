// Kysely types of W2-CONS's tables (migrations/; packages/db SCHEMA.md `consents`, `do_not_call`,
// `dncl_scrubs`; QUESTIONS.md Q1 for `consents.seq`).

import type { Buffer } from 'node:buffer';
import type { ColumnType } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;

export interface ConsentsTable {
  id: string;
  org_id: string;
  e164: string;
  channel: string;
  purpose: string;
  status: string;
  source_kind: string;
  source_ref: string;
  wording: string;
  in_writing: ColumnType<boolean, boolean | undefined, never>;
  at: Timestamp;
  /** The order appended (QUESTIONS.md Q1). pg answers bigint as a string. */
  seq: ColumnType<string, never, never>;
}

export interface DoNotCallTable {
  org_id: string;
  e164_hmac: Buffer;
  key_id: string;
  source_kind: string;
  source_ref: string;
  at: Timestamp;
  expires_at: Timestamp;
}

export interface DnclScrubsTable {
  org_id: string;
  e164_hmac: Buffer;
  key_id: string;
  checked_at: Timestamp;
  result: boolean;
}

export interface ConsentTables {
  consents: ConsentsTable;
  do_not_call: DoNotCallTable;
  dncl_scrubs: DnclScrubsTable;
}
