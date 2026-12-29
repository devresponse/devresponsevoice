// Running the sms module's queries (db/README.md, "Rules"; packages/db transactions.ts): every query
// runs inside `inModule(tx, 'sms', …)`, as voice_sms in an organization's transaction and as
// voice_sms_platform in a platform one, so it reaches only the sms schema and reads core. Other
// modules' tables are reached only through cross-module.ts or the contracts' interfaces.

import { type AnyTransaction, inModule, type ModuleTransaction } from '@devresponse/voice-db';

export type SmsTrx = ModuleTransaction<'sms'>;

/** Runs `work` as the sms module in `tx`. Calls nest, so a helper may call another that enters sms too. */
export function scoped<T>(tx: AnyTransaction, work: (trx: SmsTrx) => Promise<T>): Promise<T> {
  return inModule(tx, 'sms', work);
}
