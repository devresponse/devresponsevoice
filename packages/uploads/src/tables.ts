// Kysely types of the uploads package's own table (migrations/; packages/db SCHEMA.md `uploads`).

import type { ColumnType, Generated } from 'kysely';

/** `bigint` columns: pg reads them as strings, and the package writes numbers. */
type BigIntColumn = ColumnType<string, number, number>;

export interface UploadsTable {
  id: string;
  org_id: string;
  kind: string;
  file_name: string;
  declared_type: string;
  declared_size_bytes: BigIntColumn;
  checked_type: string | null;
  size_bytes: ColumnType<string | null, number | null, number | null>;
  staging_key: string;
  final_key: string | null;
  storage_id: string;
  status: string;
  expires_at: Date;
  created_at: ColumnType<Date, Date | undefined, never>;
  updated_at: Generated<Date>;
}

export interface UploadTables {
  uploads: UploadsTable;
}
