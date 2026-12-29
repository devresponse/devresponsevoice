// The runner's tables are the calls module's (db/migrations/20261229000200_calls_baseline.sql):
// calls.calls, calls.state, calls.commands, calls.turns and calls.engine_events, with core read
// beside them. Every query runs inside `scoped`, as the calls module (voice_calls, or
// voice_calls_platform in a platform transaction).

import { type AllTables, type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type CallsTransaction = Transaction<AllTables>;

/** Runs `work` as the calls module inside `tx`. */
export function scoped<T>(tx: AnyTransaction, work: (db: CallsTransaction) => Promise<T>): Promise<T> {
  return inModule(tx, 'calls', work);
}

/** A call's direction, as the calls.calls check allows it. */
export type Direction = 'inbound' | 'outbound';
