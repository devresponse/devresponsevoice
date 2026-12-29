// Call setup runs as the calls module (db/migrations/20261229000200_calls_baseline.sql): it writes
// calls.calls and reads core (organizations, agents, numbers, contact identities). Every query runs
// inside `scoped`, as voice_calls, or voice_calls_platform in a platform transaction.

import { type AllTables, type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type CallsTransaction = Transaction<AllTables>;

/** Runs `work` as the calls module inside `tx`. */
export function scoped<T>(tx: AnyTransaction, work: (db: CallsTransaction) => Promise<T>): Promise<T> {
  return inModule(tx, 'calls', work);
}

/**
 * The contact a phone number belongs to in the transaction's organization, from core's contact
 * identities (a phone identity's value_norm is its E.164 number), or null. A contact merged into
 * another has handed its identities over, so the one found is the survivor.
 */
export async function contactIdForNumber(db: CallsTransaction, e164: string): Promise<string | null> {
  const row = await db
    .selectFrom('core.contact_identities as identities')
    .innerJoin('core.contacts as contacts', (join) =>
      join.onRef('contacts.org_id', '=', 'identities.org_id').onRef('contacts.id', '=', 'identities.contact_id'),
    )
    .select('identities.contact_id')
    .where('identities.kind', '=', 'phone')
    .where('identities.value_norm', '=', e164)
    .where('contacts.merged_into_id', 'is', null)
    .executeTakeFirst();
  return row?.contact_id ?? null;
}

/** An agent row's JSON columns, as W1-API writes them: voices by engine, transfer targets as a list. */
export function agentFields<T extends { voices: unknown; transfer_targets: unknown }>(
  agent: T,
): Omit<T, 'voices' | 'transfer_targets'> & { voices: Record<string, string>; transfer_targets: unknown[] } {
  const voices =
    typeof agent.voices === 'object' && agent.voices !== null && !Array.isArray(agent.voices) ? agent.voices : {};
  return {
    ...agent,
    voices: voices as Record<string, string>,
    transfer_targets: Array.isArray(agent.transfer_targets) ? agent.transfer_targets : [],
  };
}
