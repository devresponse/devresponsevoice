// The ops module's failover tables, from the generated types of db/migrations
// (20261229000900_ops_baseline.sql): ops.vendor_bindings, ops.vendor_health, ops.failover_breakers.
// Every query runs inside `scoped`, as the ops module (db/README.md, "Rules").

import {
  type AllTables,
  type AnyTransaction,
  inModule,
  type OpsFailoverBreakersTable,
  type OpsVendorBindingsTable,
  type OpsVendorHealthTable,
} from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type FailoverBreakersTable = OpsFailoverBreakersTable;
export type VendorBindingsTable = OpsVendorBindingsTable;
export type VendorHealthTable = OpsVendorHealthTable;

export interface FailoverTables {
  'ops.failover_breakers': FailoverBreakersTable;
  'ops.vendor_bindings': VendorBindingsTable;
  'ops.vendor_health': VendorHealthTable;
}

/** Runs `work` as the ops module in `tx` (inModule), the only way this package reaches its tables. */
export function scoped<T>(tx: AnyTransaction, work: (db: Transaction<AllTables>) => Promise<T>): Promise<T> {
  return inModule(tx, 'ops', work);
}
