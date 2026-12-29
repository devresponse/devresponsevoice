// The ops module's credential tables (db/migrations/20261229000900_ops_baseline.sql): ops.credentials
// and ops.termination_credentials, typed by hand where a column holds JSON this package reads. Every
// query runs inside `scoped`, as the ops module (db/README.md, "Rules").

import { type AllTables, type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { ColumnType, Generated, Transaction } from 'kysely';

export interface CredentialsTable {
  id: string;
  version: number;
  org_id: string;
  vendor: string;
  public_fields: ColumnType<Record<string, string>, string, string>;
  secret_ciphertext: Uint8Array;
  wrapped_data_key: Uint8Array;
  key_ref: string;
  webhook_secret_ciphertext: Uint8Array | null;
  route_token: string;
  status: string;
  validated_at: Date | null;
  quota_told_at: Date | null;
  invalid_told_at: Generated<Date | null>;
  carrier_told_at: Generated<Date | null>;
  superseded_at: Date | null;
  removed_at: Date | null;
  /** bigint: pg answers it as a string. */
  event_version: ColumnType<string, number | string | undefined, number | string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Trunk termination passwords, one row per version. */
export interface TerminationCredentialsTable {
  trunk_id: string;
  version: number;
  username: string;
  password_ciphertext: Uint8Array | null;
  wrapped_data_key: Uint8Array | null;
  key_ref: string | null;
  issued_at: Date;
  activated_at: Date | null;
  retired_at: Date | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CredentialTables {
  'ops.credentials': CredentialsTable;
  'ops.termination_credentials': TerminationCredentialsTable;
}

/** Every table, with this package's own typed as above. */
export type CredentialDatabase = Omit<AllTables, keyof CredentialTables> & CredentialTables;

/** Runs `work` as the ops module in `tx` (inModule), the only way this package reaches its tables. */
export function scoped<T>(tx: AnyTransaction, work: (db: Transaction<CredentialDatabase>) => Promise<T>): Promise<T> {
  return inModule<T, CredentialDatabase>(tx, 'ops', work);
}
