// Kysely types of the credentials package's own table (migrations/; packages/db SCHEMA.md).

import type { ColumnType, Generated } from 'kysely';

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
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Trunk termination passwords, one row per version (migrations/…_credentials_termination.sql). */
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
  credentials: CredentialsTable;
  termination_credentials: TerminationCredentialsTable;
}
