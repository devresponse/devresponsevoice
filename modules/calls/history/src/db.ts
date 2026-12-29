// How this package reaches the database (db/README.md, "Rules"): every query runs as the calls module,
// inside `inModule(tx, 'calls', …)`, on schema-qualified tables (calls.calls, calls.legs, calls.turns,
// calls.state and calls.org_settings). Nothing here touches another module's schema.

import { type AllTables, type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type CallsDb = Transaction<AllTables>;

/** Runs `work` as the calls module in `tx` (voice_calls, or voice_calls_platform in a platform transaction). */
export function calls<T>(tx: AnyTransaction, work: (db: CallsDb) => Promise<T>): Promise<T> {
  return inModule(tx, 'calls', work);
}
