// How this package reaches the database (db/README.md, "Rules"; brief rule 2): every query runs inside
// `inModule` of the module that owns its table, with schema-qualified names. W1-API's own tables are
// core's, so `core(tx, work)` is the usual door; a few features read or write another module's tables,
// each through a small, clearly named function in a nested `inModule(tx, '<module>', …)` call, listed
// in README.md ("Other modules' tables").

import { type AllTables, type AnyTransaction, inModule, inModulePlatform } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type CoreDb = Transaction<AllTables>;

/** Runs `work` as the core module in `tx` (voice_core, or voice_core_platform in a platform transaction). */
export function core<T>(tx: AnyTransaction, work: (db: CoreDb) => Promise<T>): Promise<T> {
  return inModule(tx, 'core', work);
}

/** Runs `work` as core's platform role, even in an organization's transaction (cross-org reads only). */
export function corePlatform<T>(tx: AnyTransaction, work: (db: CoreDb) => Promise<T>): Promise<T> {
  return inModulePlatform(tx, 'core', work);
}
