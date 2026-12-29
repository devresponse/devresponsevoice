// Which contact an email thread is with (Yuri, 28 December 2026, for the unified inbox): the contact that
// core.contact_identities gives the thread's counterpart address (kind `email`), followed to the contact
// it was merged into. A thread takes it when it starts; a contact created, changed, merged or deleted
// later reaches the threads through core's events (consumers.ts), which recompute the link from core as
// it is then, so events applied late or twice give the same result. A thread whose contact the caller
// named (an inbox reply to a known contact) keeps that one while core gives none.

import type { AnyTransaction } from '@devresponse/voice-db';
import { emitThread } from './events.ts';
import type { EmailTrx } from './scope.ts';

/** Merges followed at most: a longer chain is a loop or a bug, and the link stays where it got. */
const MERGE_HOPS = 10;

/** The contact `id` was merged into, at the end of the chain; null when it no longer exists. */
export async function survivorOf(trx: EmailTrx, id: string): Promise<string | null> {
  let current = id;
  for (let hop = 0; hop < MERGE_HOPS; hop += 1) {
    const row = await trx
      .selectFrom('core.contacts')
      .select('merged_into_id')
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined) return null;
    if (row.merged_into_id === null) return current;
    current = row.merged_into_id;
  }
  return current;
}

/** The contact an address belongs to now, or null. Inside the email module, as the organization. */
export async function contactFor(trx: EmailTrx, address: string): Promise<string | null> {
  const found = await trx
    .selectFrom('core.contact_identities')
    .select('contact_id')
    .where('kind', '=', 'email')
    .where('value_norm', '=', address.trim().toLowerCase())
    .executeTakeFirst();
  return found === undefined ? null : survivorOf(trx, found.contact_id);
}

/** What core's contact events carry (core.contact.created.v1, .updated.v1, .merged.v1, .deleted.v1). */
export interface ContactEventPayload {
  contact_id: string;
  identities: Array<{ kind: string; value_norm: string }>;
  merged_into_id?: string | null;
}

/** Reads a contact event's payload, or throws: a payload that isn't one is core's bug. */
export function contactPayload(payload: Record<string, unknown>): ContactEventPayload {
  const { contact_id, identities, merged_into_id } = payload;
  if (typeof contact_id !== 'string' || contact_id === '') throw new TypeError('a contact event has a contact_id');
  const list = Array.isArray(identities) ? identities : [];
  return {
    contact_id,
    identities: list.flatMap((one: unknown) => {
      const { kind, value_norm } = (one ?? {}) as Record<string, unknown>;
      return typeof kind === 'string' && typeof value_norm === 'string' ? [{ kind, value_norm }] : [];
    }),
    merged_into_id: typeof merged_into_id === 'string' ? merged_into_id : null,
  };
}

/**
 * Applies a contact event to the organization's threads: every thread that names one of the contacts,
 * or whose counterpart is one of its addresses, gets the contact core gives its counterpart now. Each
 * thread whose link changes is emitted as `email.thread.updated.v1`; for a deleted contact, also each
 * one its foreign key unlinked (ON DELETE SET NULL) before the event came. A thread whose counterpart
 * core gives no contact keeps a contact that still exists: one an inbox reply named. Answers how many
 * changed. Inside the email module, in the event's organization's transaction.
 */
export async function relinkThreads(
  tx: AnyTransaction,
  trx: EmailTrx,
  event: ContactEventPayload,
  options: { deleted?: boolean } = {},
): Promise<number> {
  const contacts = [event.contact_id, ...(event.merged_into_id ? [event.merged_into_id] : [])];
  const addresses = event.identities
    .filter((one) => one.kind === 'email')
    .map((one) => one.value_norm.trim().toLowerCase());
  const candidates = await trx
    .selectFrom('email.threads')
    .select(['id', 'counterpart', 'contact_id'])
    .where((eb) =>
      eb.or([
        eb('contact_id', 'in', contacts),
        ...(addresses.length === 0 ? [] : [eb('counterpart', 'in', addresses)]),
      ]),
    )
    .orderBy('id')
    .forUpdate()
    .execute();
  let changed = 0;
  for (const row of candidates) {
    let contact = await contactFor(trx, row.counterpart);
    if (contact === null && row.contact_id !== null) {
      // Named by the caller, not by the address: kept while it exists, moved along a merge.
      contact = await survivorOf(trx, row.contact_id);
    }
    if (contact === row.contact_id) {
      if (options.deleted && contact === null) await emitThread(tx, trx, row.id);
      continue;
    }
    await trx.updateTable('email.threads').set({ contact_id: contact }).where('id', '=', row.id).execute();
    await emitThread(tx, trx, row.id);
    changed += 1;
  }
  return changed;
}
