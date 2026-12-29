// Where this package's queries run (db/README.md, "Rules"): every query on an appointments.* table
// runs inside `inModule(tx, 'appointments', …)`, as voice_appointments (or voice_appointments_platform),
// with schema-qualified table names. A service method enters the module once with `scoped`, and the
// helpers it calls take the transaction with `apptDb`, which refuses to run anywhere else. Reading
// `core` needs nothing more: every module role may read it.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { currentModule, inModule, type ModuleTables, type ModuleTransaction, orgDb } from '@devresponse/voice-db';

export type Db = ModuleTransaction<'appointments'>;

/** Runs `work` as the appointments module in the organization's transaction. */
export function scoped<T>(tx: OrgTransaction, work: (db: Db) => Promise<T>): Promise<T> {
  return inModule(tx, 'appointments', work);
}

/** The Kysely transaction, while `tx` runs as the appointments module; throws anywhere else. */
export function apptDb(tx: OrgTransaction): Db {
  const module = currentModule(tx);
  if (module !== 'appointments') {
    throw new Error(`appointments: a query ran as ${module ?? 'no module'}; run it inside scoped(tx, …)`);
  }
  return orgDb<ModuleTables<'appointments'>>(tx);
}
