// Kysely types of the qr module's tables (db/migrations/20261231060000_qr_baseline.sql), with the column
// types narrowed to the contracts' own. The generated types are in packages/db/src/schema/qr.ts.

import type { QrLanguage, QrMark, QrSize, QrTarget, QrTemplate } from '@devresponse/voice-contracts';
import type { AllTables } from '@devresponse/voice-db';
import type { ColumnType } from 'kysely';

type DefaultTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface QrCodesTable {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  target: QrTarget;
  target_url: string | null;
  enabled: boolean;
  template: QrTemplate;
  size: QrSize;
  mark: QrMark;
  message: string | null;
  language: QrLanguage;
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
}

export interface QrScanDaysTable {
  org_id: string;
  code_id: string;
  day: ColumnType<Date | string, string, string>;
  /** bigint, read as text. */
  scans: ColumnType<string, number, number>;
  last_at: Date;
}

export interface QrOrgSettingsTable {
  org_id: string;
  profile_url: string | null;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
}

export interface QrTables {
  'qr.codes': QrCodesTable;
  'qr.scan_days': QrScanDaysTable;
  'qr.org_settings': QrOrgSettingsTable;
}

/** What the module's queries see: its own tables, and the organizations, which every module may read. */
export type QrDb = QrTables & Pick<AllTables, 'core.orgs'>;
